//
// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
//

/**
 * Pilot ingress (Fort Knox control C34).
 *
 * Design: kealu-security detection/c34-pilot-ingress-design.md.
 *
 * A per-centre code is the first 10 base32 characters of
 * HMAC-SHA256(centre secret, window number). Nothing about a code is stored.
 * All limits and the rotation window come from settings, not constants.
 * Counters live in memory and reset on restart; the app must run as one instance.
 *
 * Nothing in this module logs. Callers log through telemetry.ts and must never
 * pass the code or the raw address to the diagnostic channel.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

export type IngressMode = 'code' | 'deny-default';

export type EntryOutcome = 'valid' | 'invalid' | 'rate-limited' | 'denied';

export type AlertType =
  | 'off_allowlist_valid_code'
  | 'failure_velocity'
  | 'per_code_cap'
  | 'staff_page_use'
  | 'rotation_failure'
  | 'alerts_capped';

export type AlertState = 'OPEN' | 'CONFIRMED-LEGITIMATE' | 'SUSPECT' | 'NO-ACTION';

export interface IngressSettings {
  mode: IngressMode;
  rotationWindowS: number;
  failVelocityLimit: number;
  failVelocityWindowS: number;
  failWaitS: number;
  perCodeCap: number;
  /** Multiplier applied to the per-code cap for an address not on the allowlist. */
  offAllowlistFactor: number;
  allowlistTtlS: number;
  /**
   * Number of trusted proxies in front of the app. The caller address is the value
   * that many places from the right of X-Forwarded-For. 0 means the header is not trusted.
   * Required: there is no default, because a wrong count lets a caller choose its own address.
   */
  trustedProxyHops: number;
  /** Most alerts kept per centre. Past it, one summary alert per hour stands for the rest. */
  alertCapPerCentre: number;
  /** centre id -> secret */
  centreSecrets: ReadonlyMap<string, string>;
  /** centre id -> staff secret */
  staffSecrets: ReadonlyMap<string, string>;
}

export interface IngressAlert {
  id: string;
  type: AlertType;
  state: AlertState;
  centreId: string;
  /** Kept with the alert for the owner to judge; never in the access log. */
  address: string;
  raisedAt: number;
  /** On an alerts_capped summary: the alert type whose cap was reached. */
  capType?: AlertType;
  /** On an alerts_capped summary: how many alerts of that type were not stored this hour. */
  suppressed?: number;
}

export interface EntryResult {
  outcome: EntryOutcome;
  /** Present when the code matched a centre (valid or denied). */
  centreId?: string;
  /** Window number of the matching code. */
  codeWindow?: number;
  /** 'allowlisted' or 'other' — never the address. */
  networkClass: 'allowlisted' | 'other';
  retryAfterS?: number;
  alerts: IngressAlert[];
}

/** What callerAddress returns when it cannot tell. It is never a real address and is never allowlisted. */
export const UNKNOWN_ADDRESS = 'unknown';

const CENTRE_ID_RE = /^[A-Z0-9_]{1,32}$/;
const MIN_SECRET_BYTES = 32;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Read a numeric setting and refuse a value outside [min, max], so a typo cannot disable a limit. */
function intSetting(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`ingress: setting ${name} must be a number from ${min} to ${max}`);
  }
  return n;
}

/**
 * A whole-number setting with no default. The network path in front of the app is not
 * known to the app, so the count of trusted proxies must be set on purpose.
 */
function requiredIntSetting(env: Record<string, string | undefined>, name: string, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') throw new Error(`ingress: setting ${name} must be set`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`ingress: setting ${name} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

/**
 * Read settings from the environment. Throws, so the caller fails closed, when
 * a secret is under 32 bytes, or when `code` mode has no centre secret.
 * The error message names settings, never values.
 */
export function loadIngressSettings(env: Record<string, string | undefined> = process.env): IngressSettings {
  const rawMode = env.INGRESS_MODE ?? 'deny-default';
  if (rawMode !== 'code' && rawMode !== 'deny-default') {
    throw new Error('ingress: INGRESS_MODE must be "code" or "deny-default"');
  }

  const centreSecrets = new Map<string, string>();
  const staffSecrets = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    const m = /^(INGRESS|STAFF)_SECRET_(.+)$/.exec(name);
    if (!m || value === undefined) continue;
    const id = m[2];
    if (!CENTRE_ID_RE.test(id)) {
      throw new Error(`ingress: ${name} has a centre id that is not [A-Z0-9_]{1,32}`);
    }
    if (Buffer.byteLength(value, 'utf8') < MIN_SECRET_BYTES) {
      throw new Error(`ingress: ${name} is under ${MIN_SECRET_BYTES} bytes`);
    }
    (m[1] === 'INGRESS' ? centreSecrets : staffSecrets).set(id, value);
  }

  if (rawMode === 'code' && centreSecrets.size === 0) {
    throw new Error('ingress: INGRESS_MODE=code needs at least one INGRESS_SECRET_<CENTRE_ID>');
  }

  return {
    mode: rawMode,
    rotationWindowS: intSetting(env, 'ROTATION_WINDOW_S', 600, 60, 3600),
    failVelocityLimit: intSetting(env, 'FAIL_VELOCITY_LIMIT', 5, 1, 20),
    failVelocityWindowS: intSetting(env, 'FAIL_VELOCITY_WINDOW_S', 60, 10, 3600),
    failWaitS: intSetting(env, 'FAIL_WAIT_S', 10, 1, 300),
    perCodeCap: intSetting(env, 'PER_CODE_CAP', 60, 1, 1000),
    offAllowlistFactor: intSetting(env, 'OFF_ALLOWLIST_FACTOR', 0.5, 0.1, 1),
    allowlistTtlS: intSetting(env, 'ALLOWLIST_TTL_S', 86_400, 60, 604_800),
    trustedProxyHops: requiredIntSetting(env, 'TRUSTED_PROXY_HOPS', 0, 5),
    alertCapPerCentre: intSetting(env, 'ALERT_CAP_PER_CENTRE', 200, 10, 10_000),
    centreSecrets,
    staffSecrets,
  };
}

function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** First 10 base32 characters (50 bits) of HMAC-SHA256(secret, window). */
export function deriveCode(secret: string, windowNumber: number): string {
  return base32(createHmac('sha256', secret).update(String(windowNumber)).digest()).slice(0, 10);
}

/** Normalise what an applicant typed: uppercase, drop spaces and dashes. */
export function normaliseCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]/g, '');
}

/** A centre secret the server can derive codes from: a string of at least 32 bytes. */
function usableSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && Buffer.byteLength(secret, 'utf8') >= MIN_SECRET_BYTES;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class IngressGuard {
  /**
   * Two throttle buckets: one for addresses on the allowlist for any centre and one for every
   * other address. Neither is keyed on a single address. A flood from outside the allowlist
   * slows only callers outside it.
   */
  private readonly _buckets: Record<'on' | 'off', { failures: number[]; nextAllowedAt: number }> = {
    on: { failures: [], nextAllowedAt: 0 },
    off: { failures: [], nextAllowedAt: 0 },
  };
  /** Keyed by centre and address, so one centre's staff cannot allowlist an address for another. */
  private readonly _allowlist = new Map<string, number>();
  private readonly _staffFailures = new Map<string, number[]>();
  private readonly _codeCounts = new Map<string, number>();
  private readonly _alertedAt = new Map<string, number>();
  private readonly _capAlerted = new Set<string>();
  private readonly _alerts = new Map<string, IngressAlert>();
  /** Stored alerts per centre and alert type, so a flood of one type cannot suppress another. */
  private readonly _alertCounts = new Map<string, number>();
  private readonly _summaries = new Map<string, IngressAlert>();

  constructor(
    readonly settings: IngressSettings,
    private readonly _clock: () => number = Date.now,
  ) {}

  private _windowNumber(nowMs: number): number {
    return Math.floor(nowMs / 1000 / this.settings.rotationWindowS);
  }

  isAllowlisted(centreId: string, address: string): boolean {
    if (address === UNKNOWN_ADDRESS) return false;
    const key = `${centreId}|${address}`;
    const exp = this._allowlist.get(key);
    if (exp === undefined) return false;
    if (this._clock() >= exp) {
      this._allowlist.delete(key);
      return false;
    }
    return true;
  }

  /** Add an address for one centre with the allowlist expiry. */
  allowAddress(centreId: string, address: string): boolean {
    if (address === UNKNOWN_ADDRESS) return false;
    this._allowlist.set(`${centreId}|${address}`, this._clock() + this.settings.allowlistTtlS * 1000);
    return true;
  }

  /**
   * Match a code against every centre and the current and previous window.
   * Does not stop at the first match, so timing does not reveal which centre or window.
   */
  private _match(code: string): { centreId: string; window: number } | null {
    const current = this._windowNumber(this._clock());
    let found: { centreId: string; window: number } | null = null;
    for (const [centreId, secret] of this.settings.centreSecrets) {
      if (!usableSecret(secret)) continue; // reported by _checkRotation
      for (const w of [current, current - 1]) {
        if (safeEqual(code, deriveCode(secret, w)) && found === null) {
          found = { centreId, window: w };
        }
      }
    }
    return found;
  }

  /**
   * Rotation failure: the server cannot derive a centre's current code at request time
   * because that centre's secret is missing or unusable, or code mode has no centre at all.
   * Raises one alert per centre per hour. The start-up check refuses such settings, so this
   * covers settings that change or are damaged after start.
   */
  private _checkRotation(address: string, now: number): IngressAlert[] {
    const out: IngressAlert[] = [];
    const hour = Math.floor(now / 3_600_000);
    const bad: string[] = [];
    for (const [centreId, secret] of this.settings.centreSecrets) {
      if (!usableSecret(secret)) bad.push(centreId);
    }
    if (this.settings.mode === 'code' && this.settings.centreSecrets.size === 0) bad.push('ALL');
    for (const centreId of bad) {
      const a = this._raise('rotation_failure', centreId, address, `rot|${centreId}|${hour}`, now);
      if (a) out.push(a);
    }
    return out;
  }

  /**
   * Remove every cap summary whose hour has closed and return it with its final count, so the
   * caller can log it once more. The stored copy in `_alerts` keeps the final count too.
   */
  takeClosedSummaries(): IngressAlert[] {
    const hour = Math.floor(this._clock() / 3_600_000);
    const out: IngressAlert[] = [];
    for (const [k, a] of this._summaries) {
      if (Math.floor(a.raisedAt / 3_600_000) < hour) {
        out.push(a);
        this._summaries.delete(k);
      }
    }
    return out;
  }

  private _pruneFailures(bucket: { failures: number[] }, now: number): void {
    const cutoff = now - this.settings.failVelocityWindowS * 1000;
    while (bucket.failures.length > 0 && bucket.failures[0] <= cutoff) bucket.failures.shift();
  }

  /** True when the address is on the allowlist for any centre. */
  private _allowlistedAnywhere(address: string, now: number): boolean {
    if (address === UNKNOWN_ADDRESS) return false;
    const suffix = `|${address}`;
    for (const [key, exp] of this._allowlist) {
      if (key.endsWith(suffix) && now < exp) return true;
    }
    return false;
  }

  private _raise(type: AlertType, centreId: string, address: string, dedupeKey: string, now: number): IngressAlert | null {
    // A dedupe entry older than 24 h can no longer suppress anything, so drop it.
    for (const [k, t] of this._alertedAt) {
      if (now - t >= 86_400_000) {
        this._alertedAt.delete(k);
        this._summaries.delete(k);
      }
    }
    const last = this._alertedAt.get(dedupeKey);
    if (last !== undefined && now - last < 86_400_000) return null;
    this._alertedAt.set(dedupeKey, now);

    const countKey = `${centreId}|${type}`;
    const stored = this._alertCounts.get(countKey) ?? 0;
    if (stored >= this.settings.alertCapPerCentre) {
      // Past the cap for this centre and type nothing more of that type is stored. One stored
      // summary alert per centre, type and hour stands for the rest and counts them.
      const summaryKey = `capped|${centreId}|${type}|${Math.floor(now / 3_600_000)}`;
      const existing = this._summaries.get(summaryKey);
      if (existing) {
        existing.suppressed = (existing.suppressed ?? 0) + 1;
        return null;
      }
      const summary: IngressAlert = {
        id: randomUUID(),
        type: 'alerts_capped',
        state: 'OPEN',
        centreId,
        address: UNKNOWN_ADDRESS,
        raisedAt: now,
        capType: type,
        suppressed: 1,
      };
      this._alertedAt.set(summaryKey, now);
      this._summaries.set(summaryKey, summary);
      this._alerts.set(summary.id, summary);
      return summary;
    }
    const alert: IngressAlert = {
      id: randomUUID(),
      type,
      state: 'OPEN',
      centreId,
      address,
      raisedAt: now,
    };
    // An alert never closes by timeout, so it is never evicted here.
    this._alerts.set(alert.id, alert);
    this._alertCounts.set(countKey, stored + 1);
    return alert;
  }

  /**
   * Raise an alert for staff page use. A failed try (`ok` false) stores at most one alert per
   * centre per hour, whatever the source address, so a caller who knows only a centre id cannot
   * fill the store. A successful try is deduplicated per centre and address for 24 h.
   */
  raiseStaffAlert(centreId: string, address: string, ok: boolean): IngressAlert | null {
    const now = this._clock();
    const key = ok ? `staff|${centreId}|${address}` : `staffbad|${centreId}|${Math.floor(now / 3_600_000)}`;
    return this._raise('staff_page_use', centreId, address, key, now);
  }

  getAlert(id: string): IngressAlert | undefined {
    return this._alerts.get(id);
  }

  /** CONFIRMED-LEGITIMATE closes the alert and adds its address with the allowlist expiry. */
  confirmLegitimate(id: string): IngressAlert | null {
    const alert = this._alerts.get(id);
    if (!alert || alert.state !== 'OPEN' || alert.type !== 'off_allowlist_valid_code') return null;
    if (alert.address === UNKNOWN_ADDRESS) return null;
    alert.state = 'CONFIRMED-LEGITIMATE';
    this.allowAddress(alert.centreId, alert.address);
    return alert;
  }

  /** True when `centreId` has a staff secret, so callers can reject any other value first. */
  isKnownStaffCentre(centreId: string): boolean {
    return this.settings.staffSecrets.has(centreId);
  }

  /**
   * Verify the staff secret for a centre in constant time. Failed tries are limited per centre
   * and caller address with the entry limit and wait, and never lock the whole centre, so an
   * outside caller cannot keep a centre's staff out. 'limited' means the try was refused unread.
   */
  checkStaffSecret(centreId: string, presented: string, callerAddress: string): 'ok' | 'bad' | 'limited' {
    const secret = this.settings.staffSecrets.get(centreId);
    if (secret === undefined) return 'bad';
    const now = this._clock();
    const cutoff = now - this.settings.failVelocityWindowS * 1000;
    // Forget callers whose failures have all aged out, so the map stays bounded.
    if (this._staffFailures.size > 1000) {
      for (const [k, v] of this._staffFailures) {
        if (v.every((t) => t <= cutoff)) this._staffFailures.delete(k);
      }
    }
    const key = `${centreId}|${callerAddress}`;
    const fails = (this._staffFailures.get(key) ?? []).filter((t) => t > cutoff);
    if (fails.length > this.settings.failVelocityLimit) {
      const last = fails[fails.length - 1];
      if (now - last < this.settings.failWaitS * 1000) {
        this._staffFailures.set(key, fails);
        return 'limited';
      }
    }
    const ok = safeEqual(presented, secret);
    if (!ok) fails.push(now);
    if (fails.length > 0) this._staffFailures.set(key, fails);
    else this._staffFailures.delete(key);
    return ok ? 'ok' : 'bad';
  }

  /** Make one entry attempt. `address` is held in memory for the allowlist and alert only. */
  attempt(rawCode: string, address: string): EntryResult {
    const now = this._clock();
    const s = this.settings;
    const alerts: IngressAlert[] = this._checkRotation(address, now);

    // Two buckets, on and off the allowlist. A try during the wait is refused, not queued.
    const bucketName = this._allowlistedAnywhere(address, now) ? 'on' : 'off';
    const bucket = this._buckets[bucketName];
    if (now < bucket.nextAllowedAt) {
      return {
        outcome: 'rate-limited',
        networkClass: bucketName === 'on' ? 'allowlisted' : 'other',
        retryAfterS: Math.max(1, Math.ceil((bucket.nextAllowedAt - now) / 1000)),
        alerts,
      };
    }

    const match = this._match(normaliseCode(rawCode));
    // The allowlist is per centre, so the class is known only once a code names its centre.
    const allowlisted = match ? this.isAllowlisted(match.centreId, address) : false;
    const networkClass = allowlisted ? 'allowlisted' : 'other';
    let result: EntryResult;

    if (!match) {
      bucket.failures.push(now);
      result = { outcome: 'invalid', networkClass, alerts };
    } else {
      const { centreId, window } = match;
      const base = { centreId, codeWindow: window, networkClass, alerts } as const;

      if (s.mode === 'deny-default' && !allowlisted) {
        const a = this._raise('off_allowlist_valid_code', centreId, address, `off|${centreId}|${address}`, now);
        if (a) alerts.push(a);
        result = { ...base, outcome: 'denied' };
      } else {
        const cap = Math.max(1, Math.floor(s.perCodeCap * (allowlisted ? 1 : s.offAllowlistFactor)));
        const countKey = `${centreId}|${window}`;
        const count = this._codeCounts.get(countKey) ?? 0;
        // Counts for windows older than the previous one can never be read again.
        for (const k of this._codeCounts.keys()) {
          if (Number(k.split('|')[1]) < this._windowNumber(now) - 1) this._codeCounts.delete(k);
        }
        if (count >= cap) {
          if (!this._capAlerted.has(countKey)) {
            this._capAlerted.add(countKey);
            const a = this._raise('per_code_cap', centreId, address, `cap|${countKey}`, now);
            if (a) alerts.push(a);
          }
          result = { ...base, outcome: 'rate-limited', retryAfterS: s.rotationWindowS };
        } else {
          this._codeCounts.set(countKey, count + 1);
          if (!allowlisted) {
            const a = this._raise('off_allowlist_valid_code', centreId, address, `off|${centreId}|${address}`, now);
            if (a) alerts.push(a);
          }
          result = { ...base, outcome: 'valid' };
        }
      }
    }

    // While the failure rate is over the limit, every processed try starts a wait.
    this._pruneFailures(bucket, now);
    if (bucket.failures.length > s.failVelocityLimit) {
      bucket.nextAllowedAt = now + s.failWaitS * 1000;
      // One velocity alert per bucket per hour; the address is the latest caller, not a claim about the source.
      const a = this._raise('failure_velocity', 'ALL', address, `vel|${bucketName}|${Math.floor(now / 3_600_000)}`, now);
      if (a) alerts.push(a);
    }
    return result;
  }
}

const g = globalThis as unknown as { ingressGuard?: IngressGuard };

/** The process-wide guard. Throws, so the route fails closed, when settings are invalid. */
export function getIngressGuard(): IngressGuard {
  if (!g.ingressGuard) g.ingressGuard = new IngressGuard(loadIngressSettings());
  return g.ingressGuard;
}

/** Tests only. */
export function _resetIngressGuard(): void {
  delete g.ingressGuard;
}

/**
 * Caller address as the trusted proxy saw it: the value `hops` places from the right of
 * X-Forwarded-For, because each trusted proxy appends the address it received from, and
 * everything to the left is client-chosen. With 0 hops the header is ignored. Never logged
 * except on the alert channel.
 */
export function callerAddress(req: Request, hops: number): string {
  if (hops < 1) return UNKNOWN_ADDRESS;
  const parts = (req.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const picked = parts[parts.length - hops];
  return picked && picked.length <= 64 ? picked : UNKNOWN_ADDRESS;
}

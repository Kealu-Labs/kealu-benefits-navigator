// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
/**
 * Pilot ingress (C34): one test per falsifier in the design, plus the cap,
 * deny-default and start-up refusal. Secrets here are fake test values.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  IngressGuard,
  deriveCode,
  callerAddress,
  loadIngressSettings,
  type IngressSettings,
} from '@/lib/ingress';

const SECRET_A = 'test-secret-A-0123456789abcdef0123456789abcdef';
const SECRET_B = 'test-secret-B-0123456789abcdef0123456789abcdef';
const WINDOW_S = 600;

function settings(over: Partial<IngressSettings> = {}): IngressSettings {
  return {
    mode: 'code',
    rotationWindowS: WINDOW_S,
    failVelocityLimit: 5,
    failVelocityWindowS: 60,
    failWaitS: 10,
    perCodeCap: 60,
    offAllowlistFactor: 0.5,
    allowlistTtlS: 86_400,
    trustedProxyHops: 1,
    alertCapPerCentre: 200,
    centreSecrets: new Map([
      ['AUSTIN_A', SECRET_A],
      ['AUSTIN_B', SECRET_B],
    ]),
    staffSecrets: new Map(),
    ...over,
  };
}

function makeClock(startMs = 1_800_000_000_000) {
  let t = startMs;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}
const win = (ms: number) => Math.floor(ms / 1000 / WINDOW_S);

afterEach(() => vi.restoreAllMocks());

describe('codes and rotation', () => {
  it('accepts the current and the previous window and refuses older ones (old code still works)', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const w = win(clock.now());
    expect(g.attempt(deriveCode(SECRET_A, w), '10.0.0.1').outcome).toBe('valid');
    expect(g.attempt(deriveCode(SECRET_A, w - 1), '10.0.0.2').outcome).toBe('valid');
    clock.advance(30_000); // keep failures out of one velocity window
    expect(g.attempt(deriveCode(SECRET_A, w - 2), '10.0.0.3').outcome).toBe('invalid');
    clock.advance(30_000);
    expect(g.attempt(deriveCode(SECRET_A, w - 3), '10.0.0.3').outcome).toBe('invalid');
  });

  it('matches independently computed known answers (HMAC-SHA256, base32, first 10 characters)', () => {
    // Computed with Python hmac and base64.b32encode, not with this module.
    expect(deriveCode(SECRET_A, 1000)).toBe('UFUTO2HRP2');
    expect(deriveCode(SECRET_A, 3000000)).toBe('3SOD7I2NEM');
  });

  it('a code is 10 base32 characters and differs per centre', () => {
    const a = deriveCode(SECRET_A, 7);
    expect(a).toMatch(/^[A-Z2-7]{10}$/);
    expect(a).not.toBe(deriveCode(SECRET_B, 7));
  });

  it('identifies the centre and tolerates spaces, dashes and lower case', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const code = deriveCode(SECRET_B, win(clock.now())).toLowerCase();
    const r = g.attempt(`${code.slice(0, 5)}-${code.slice(5)} `, '10.0.0.1');
    expect(r.outcome).toBe('valid');
    expect(r.centreId).toBe('AUSTIN_B');
  });
});

describe('failure velocity throttle (one bucket for all callers)', () => {
  it('after 6 bad codes in 60 s the next attempt is refused with a delay, from any address', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    for (let i = 0; i < 6; i++) {
      expect(g.attempt('WRONGCODE' + i, `10.0.0.${i}`).outcome).toBe('invalid');
      clock.advance(1000);
    }
    const next = g.attempt('WRONGCODE9', '192.168.1.1'); // a different address
    expect(next.outcome).toBe('rate-limited');
    expect(next.retryAfterS).toBeGreaterThan(0);
  });

  it('refuses a try during the wait even with a valid code, and does not queue it', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    for (let i = 0; i < 6; i++) g.attempt('WRONGCODE' + i, '10.0.0.1');
    const valid = deriveCode(SECRET_A, win(clock.now()));
    expect(g.attempt(valid, '10.0.0.1').outcome).toBe('rate-limited');
    clock.advance(11_000);
    expect(g.attempt(valid, '10.0.0.1').outcome).toBe('valid');
  });

  it('5 failures in 60 s do not trip it', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    for (let i = 0; i < 5; i++) g.attempt('WRONGCODE' + i, '10.0.0.1');
    expect(g.attempt('WRONGCODE5', '10.0.0.1').outcome).toBe('invalid');
  });

  it('raises a velocity alert on the breach', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const alerts = [];
    for (let i = 0; i < 6; i++) alerts.push(...g.attempt('WRONGCODE' + i, '10.0.0.1').alerts);
    expect(alerts.map((a) => a.type)).toContain('failure_velocity');
  });
});

describe('two throttle buckets', () => {
  it('a flood from outside the allowlist leaves an allowlisted address entering', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    g.allowAddress('AUSTIN_A', '10.1.1.1');
    for (let i = 0; i < 6; i++) g.attempt('WRONGCODE' + i, `198.51.100.${i}`);
    expect(g.attempt('WRONGCODE9', '198.51.100.99').outcome).toBe('rate-limited'); // off bucket is tripped
    const code = deriveCode(SECRET_A, win(clock.now()));
    expect(g.attempt(code, '10.1.1.1').outcome).toBe('valid');
  });

  it('the allowlist bucket trips on its own failures and does not slow other callers', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    g.allowAddress('AUSTIN_A', '10.1.1.1');
    for (let i = 0; i < 6; i++) g.attempt('WRONGCODE' + i, '10.1.1.1');
    expect(g.attempt('WRONGCODE9', '10.1.1.1').outcome).toBe('rate-limited');
    expect(g.attempt(deriveCode(SECRET_A, win(clock.now())), '203.0.113.9').outcome).toBe('valid');
  });

  it('a breach in either bucket raises failure_velocity', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    g.allowAddress('AUSTIN_A', '10.1.1.1');
    const types = (addr: string) => {
      const out: string[] = [];
      for (let i = 0; i < 6; i++) out.push(...g.attempt('WRONGCODE' + i, addr).alerts.map((a) => a.type));
      return out;
    };
    expect(types('10.1.1.1')).toContain('failure_velocity');
    expect(types('198.51.100.1')).toContain('failure_velocity');
  });

  it('is not keyed on a single address: many off-allowlist addresses share one bucket', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    for (let i = 0; i < 6; i++) g.attempt('WRONGCODE' + i, `198.51.100.${i}`);
    expect(g.attempt('WRONGCODE9', '192.0.2.77').outcome).toBe('rate-limited');
  });
});

describe('off-allowlist valid code', () => {
  it('is allowed and raises an alert, once per centre, address and 24 h', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const code = () => deriveCode(SECRET_A, win(clock.now()));
    const first = g.attempt(code(), '203.0.113.9');
    expect(first.outcome).toBe('valid');
    expect(first.networkClass).toBe('other');
    expect(first.alerts.map((a) => a.type)).toEqual(['off_allowlist_valid_code']);
    expect(first.alerts[0].address).toBe('203.0.113.9');
    expect(first.alerts[0].state).toBe('OPEN');
    expect(g.attempt(code(), '203.0.113.9').alerts).toHaveLength(0);
    expect(g.attempt(code(), '203.0.113.10').alerts).toHaveLength(1);
  });

  it('raises no alert from an allowlisted address; a confirmed alert adds its address', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const code = () => deriveCode(SECRET_A, win(clock.now()));
    const alert = g.attempt(code(), '203.0.113.9').alerts[0];
    expect(g.confirmLegitimate(alert.id)?.state).toBe('CONFIRMED-LEGITIMATE');
    const again = g.attempt(code(), '203.0.113.9');
    expect(again.networkClass).toBe('allowlisted');
    expect(again.alerts).toHaveLength(0);
  });

  it('an allowlist entry expires after the configured time', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    g.allowAddress('AUSTIN_A', '198.51.100.1');
    expect(g.isAllowlisted('AUSTIN_A', '198.51.100.1')).toBe(true);
    clock.advance(86_400_000 + 1);
    expect(g.isAllowlisted('AUSTIN_A', '198.51.100.1')).toBe(false);
  });

  it('an alert is not closed by the passage of time', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const alert = g.attempt(deriveCode(SECRET_A, win(clock.now())), '203.0.113.9').alerts[0];
    clock.advance(7 * 86_400_000);
    expect(g.getAlert(alert.id)?.state).toBe('OPEN');
  });
});

describe('allowlist is per centre', () => {
  it('an address allowlisted for one centre still raises an alert on another centre\'s code', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    g.allowAddress('AUSTIN_A', '10.1.1.1');
    const w = win(clock.now());
    expect(g.attempt(deriveCode(SECRET_A, w), '10.1.1.1').alerts).toHaveLength(0);
    const b = g.attempt(deriveCode(SECRET_B, w), '10.1.1.1');
    expect(b.networkClass).toBe('other');
    expect(b.alerts.map((a) => a.type)).toEqual(['off_allowlist_valid_code']);
  });

  it('in deny-default, an address allowlisted for centre A is denied on centre B', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings({ mode: 'deny-default' }), clock.now);
    g.allowAddress('AUSTIN_A', '10.1.1.1');
    expect(g.attempt(deriveCode(SECRET_B, win(clock.now())), '10.1.1.1').outcome).toBe('denied');
  });

  it('confirming an alert adds the address for that alert\'s centre only', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const alert = g.attempt(deriveCode(SECRET_A, win(clock.now())), '203.0.113.9').alerts[0];
    g.confirmLegitimate(alert.id);
    expect(g.isAllowlisted('AUSTIN_A', '203.0.113.9')).toBe(true);
    expect(g.isAllowlisted('AUSTIN_B', '203.0.113.9')).toBe(false);
  });
});

describe('rotation failure', () => {
  it('raises rotation_failure when a centre secret cannot derive a code at request time, once per centre per hour', () => {
    const clock = makeClock();
    const g = new IngressGuard(
      settings({ centreSecrets: new Map([['AUSTIN_A', SECRET_A], ['AUSTIN_B', '']]) }),
      clock.now,
    );
    const first = g.attempt('WRONGCODE1', '10.0.0.1');
    expect(first.alerts.map((a) => [a.type, a.centreId])).toEqual([['rotation_failure', 'AUSTIN_B']]);
    expect(g.attempt('WRONGCODE2', '10.0.0.1').alerts).toHaveLength(0);
    clock.advance(3_600_000);
    expect(g.attempt('WRONGCODE3', '10.0.0.1').alerts.map((a) => a.type)).toContain('rotation_failure');
  });

  it('keeps admitting the centres whose secrets work', () => {
    const clock = makeClock();
    const g = new IngressGuard(
      settings({ centreSecrets: new Map([['AUSTIN_A', SECRET_A], ['AUSTIN_B', 'short']]) }),
      clock.now,
    );
    const r = g.attempt(deriveCode(SECRET_A, win(clock.now())), '203.0.113.9');
    expect(r.outcome).toBe('valid');
    expect(r.alerts.map((a) => a.type)).toContain('rotation_failure');
  });

  it('raises it for ALL when code mode has no centre secret', () => {
    const g = new IngressGuard(settings({ centreSecrets: new Map() }));
    expect(g.attempt('WRONGCODE1', '10.0.0.1').alerts.map((a) => [a.type, a.centreId])).toEqual([['rotation_failure', 'ALL']]);
  });

  it('raises none when every secret is usable', () => {
    const g = new IngressGuard(settings());
    expect(g.attempt('WRONGCODE1', '10.0.0.1').alerts).toHaveLength(0);
  });
});

describe('alert store bounds', () => {
  it('stores at most the cap per centre and then raises one summary alert per hour', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings({ mode: 'deny-default', alertCapPerCentre: 10 }), clock.now);
    const code = deriveCode(SECRET_A, win(clock.now()));
    const raised = [];
    for (let i = 0; i < 25; i++) raised.push(...g.attempt(code, `203.0.113.${i}`).alerts);
    expect(raised.filter((a) => a.type === 'off_allowlist_valid_code')).toHaveLength(10);
    const summary = raised.filter((a) => a.type === 'alerts_capped');
    expect(summary).toHaveLength(1);
    expect(g.getAlert(summary[0].id)?.state).toBe('OPEN'); // stored, so it has a state path
    expect(summary[0].capType).toBe('off_allowlist_valid_code');
    // 25 tries: 10 stored, 15 not stored, all counted on the summary
    expect(g.getAlert(summary[0].id)?.suppressed).toBe(15);
    clock.advance(3_600_000);
    const later = g.attempt(deriveCode(SECRET_A, win(clock.now())), '203.0.113.200').alerts;
    expect(later.map((a) => a.type)).toEqual(['alerts_capped']);
  });

  it('hands back a cap summary with its final count once its hour closes, and drops it', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings({ mode: 'deny-default', alertCapPerCentre: 10 }), clock.now);
    const code = deriveCode(SECRET_A, win(clock.now()));
    for (let i = 0; i < 25; i++) g.attempt(code, `203.0.113.${i}`);
    expect(g.takeClosedSummaries()).toHaveLength(0); // hour still open
    clock.advance(3_600_000);
    const closed = g.takeClosedSummaries();
    expect(closed).toHaveLength(1);
    expect(closed[0].type).toBe('alerts_capped');
    expect(closed[0].suppressed).toBe(15);
    expect(g.takeClosedSummaries()).toHaveLength(0); // handed back once
  });

  it('a flood of staff alerts from many addresses cannot hide off-allowlist alerts for the same centre', () => {
    const clock = makeClock();
    const g = new IngressGuard(
      settings({ mode: 'deny-default', alertCapPerCentre: 10, staffSecrets: new Map([['AUSTIN_A', SECRET_A]]) }),
      clock.now,
    );
    // Unauthenticated callers know the centre id and use many addresses with a wrong secret.
    let storedStaff = 0;
    for (let i = 0; i < 500; i++) {
      const a = g.raiseStaffAlert('AUSTIN_A', `2001:db8::${i}`, false);
      if (a?.type === 'staff_page_use') storedStaff++;
    }
    expect(storedStaff).toBe(1); // one stored failed-staff alert per centre per hour
    const code = deriveCode(SECRET_A, win(clock.now()));
    const alerts = g.attempt(code, '203.0.113.9').alerts;
    expect(alerts.map((a) => a.type)).toEqual(['off_allowlist_valid_code']);
  });

  it('even past the staff cap, other alert types are still stored', () => {
    const clock = makeClock();
    const g = new IngressGuard(
      settings({ mode: 'deny-default', alertCapPerCentre: 10, staffSecrets: new Map([['AUSTIN_A', SECRET_A]]) }),
      clock.now,
    );
    // Successful staff use from distinct addresses can fill the staff cap (staff hold the secret).
    for (let i = 0; i < 30; i++) g.raiseStaffAlert('AUSTIN_A', `10.0.0.${i}`, true);
    const code = deriveCode(SECRET_A, win(clock.now()));
    expect(g.attempt(code, '203.0.113.9').alerts.map((a) => a.type)).toEqual(['off_allowlist_valid_code']);
  });

  it('failed staff use stores a new alert in the next hour', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    expect(g.raiseStaffAlert('AUSTIN_A', '1.1.1.1', false)).not.toBeNull();
    expect(g.raiseStaffAlert('AUSTIN_A', '2.2.2.2', false)).toBeNull();
    clock.advance(3_600_000);
    expect(g.raiseStaffAlert('AUSTIN_A', '3.3.3.3', false)).not.toBeNull();
  });

  it('drops dedupe entries after 24 hours so the map does not grow without bound', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings({ mode: 'deny-default' }), clock.now);
    const code = () => deriveCode(SECRET_A, win(clock.now()));
    for (let i = 0; i < 50; i++) g.attempt(code(), `203.0.113.${i}`);
    const size = () => (g as unknown as { _alertedAt: Map<string, number> })._alertedAt.size;
    expect(size()).toBe(50);
    clock.advance(86_400_000 + 1);
    g.attempt(code(), '198.51.100.1');
    expect(size()).toBe(1);
  });

  it('refuses ALERT_CAP_PER_CENTRE outside 10 to 10000', () => {
    expect(() => loadIngressSettings({ TRUSTED_PROXY_HOPS: '1', ALERT_CAP_PER_CENTRE: '2' })).toThrow(/must be a number from/);
  });
});

describe('the unknown address is never a real address', () => {
  it('allowAddress refuses it and isAllowlisted never reports it', () => {
    const g = new IngressGuard(settings({ mode: 'deny-default' }));
    expect(g.allowAddress('AUSTIN_A', 'unknown')).toBe(false);
    expect(g.isAllowlisted('AUSTIN_A', 'unknown')).toBe(false);
    expect(g.attempt(deriveCode(SECRET_A, Math.floor(Date.now() / 1000 / WINDOW_S)), 'unknown').outcome).toBe('denied');
  });

  it('confirming an alert that carries it is refused and allowlists nothing', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const alert = g.attempt(deriveCode(SECRET_A, win(clock.now())), 'unknown').alerts[0];
    expect(alert.address).toBe('unknown');
    expect(g.confirmLegitimate(alert.id)).toBeNull();
    expect(g.isAllowlisted('AUSTIN_A', 'unknown')).toBe(false);
  });
});

describe('staff secret failures', () => {
  it('limits failed tries per centre and caller address; another address and another centre are not limited', () => {
    const clock = makeClock();
    const g = new IngressGuard(
      settings({ staffSecrets: new Map([['AUSTIN_A', SECRET_A], ['AUSTIN_B', SECRET_B]]) }),
      clock.now,
    );
    for (let i = 0; i < 6; i++) expect(g.checkStaffSecret('AUSTIN_A', 'bad' + i, '203.0.113.9')).toBe('bad');
    expect(g.checkStaffSecret('AUSTIN_A', SECRET_A, '203.0.113.9')).toBe('limited');
    // No centre lockout: staff at another address still get in, and so does another centre.
    expect(g.checkStaffSecret('AUSTIN_A', SECRET_A, '10.1.1.1')).toBe('ok');
    expect(g.checkStaffSecret('AUSTIN_B', SECRET_B, '203.0.113.9')).toBe('ok');
    clock.advance(11_000);
    expect(g.checkStaffSecret('AUSTIN_A', SECRET_A, '203.0.113.9')).toBe('ok');
  });

  it('knows only configured staff centres', () => {
    const g = new IngressGuard(settings({ staffSecrets: new Map([['AUSTIN_A', SECRET_A]]) }));
    expect(g.isKnownStaffCentre('AUSTIN_A')).toBe(true);
    expect(g.isKnownStaffCentre('x'.repeat(5000))).toBe(false);
  });
});

describe('caller address', () => {
  const req = (xff?: string) =>
    new Request('http://localhost/', { headers: xff ? { 'x-forwarded-for': xff } : {} });

  it('takes the value the trusted proxy appended, not the client-chosen first value', () => {
    expect(callerAddress(req('10.1.1.1, 203.0.113.9'), 1)).toBe('203.0.113.9');
    expect(callerAddress(req('10.1.1.1, 198.51.100.4, 203.0.113.9'), 2)).toBe('198.51.100.4');
  });

  it('ignores the header with 0 hops and returns unknown when it is missing or too short', () => {
    expect(callerAddress(req('203.0.113.9'), 0)).toBe('unknown');
    expect(callerAddress(req(), 1)).toBe('unknown');
    expect(callerAddress(req('203.0.113.9'), 2)).toBe('unknown');
  });
});

describe('per-code cap', () => {
  it('allows 60 new sessions per window from allowlisted addresses, then rate-limits and alerts', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    g.allowAddress('AUSTIN_A', '10.1.1.1');
    const code = deriveCode(SECRET_A, win(clock.now()));
    for (let i = 0; i < 60; i++) expect(g.attempt(code, '10.1.1.1').outcome).toBe('valid');
    const over = g.attempt(code, '10.1.1.1');
    expect(over.outcome).toBe('rate-limited');
    expect(over.alerts.map((a) => a.type)).toContain('per_code_cap');
  });

  it('gives an off-allowlist address half the cap', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings(), clock.now);
    const code = deriveCode(SECRET_A, win(clock.now()));
    for (let i = 0; i < 30; i++) expect(g.attempt(code, '203.0.113.9').outcome).toBe('valid');
    expect(g.attempt(code, '203.0.113.9').outcome).toBe('rate-limited');
  });
});

describe('deny-default mode', () => {
  it('admits only allowlisted addresses with a valid code, and alerts on the other', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings({ mode: 'deny-default' }), clock.now);
    const code = deriveCode(SECRET_A, win(clock.now()));
    const off = g.attempt(code, '203.0.113.9');
    expect(off.outcome).toBe('denied');
    expect(off.alerts.map((a) => a.type)).toEqual(['off_allowlist_valid_code']);
    g.allowAddress('AUSTIN_A', '203.0.113.9');
    expect(g.attempt(code, '203.0.113.9').outcome).toBe('valid');
  });

  it('a denied valid code is not counted as a failed guess', () => {
    const clock = makeClock();
    const g = new IngressGuard(settings({ mode: 'deny-default' }), clock.now);
    const code = deriveCode(SECRET_A, win(clock.now()));
    for (let i = 0; i < 8; i++) expect(g.attempt(code, '203.0.113.9').outcome).toBe('denied');
  });
});

describe('settings', () => {
  const secret = 'x'.repeat(32);

  it('defaults to deny-default and the design values', () => {
    const s = loadIngressSettings({ TRUSTED_PROXY_HOPS: '1' });
    expect(s.mode).toBe('deny-default');
    expect([s.rotationWindowS, s.failVelocityLimit, s.failVelocityWindowS, s.failWaitS, s.perCodeCap, s.allowlistTtlS]).toEqual([
      600, 5, 60, 10, 60, 86_400,
    ]);
  });

  it('reads limits from the environment', () => {
    const s = loadIngressSettings({ TRUSTED_PROXY_HOPS: '1', ROTATION_WINDOW_S: '300', PER_CODE_CAP: '10' });
    expect(s.rotationWindowS).toBe(300);
    expect(s.perCodeCap).toBe(10);
  });

  it('refuses code mode with no centre secret', () => {
    expect(() => loadIngressSettings({ TRUSTED_PROXY_HOPS: '1', INGRESS_MODE: 'code' })).toThrow(/INGRESS_SECRET/);
  });

  it('refuses a secret under 32 bytes without printing it', () => {
    let msg = '';
    try {
      loadIngressSettings({ TRUSTED_PROXY_HOPS: '1', INGRESS_MODE: 'code', INGRESS_SECRET_AUSTIN_A: 'shortsecretvalue' });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/under 32 bytes/);
    expect(msg).not.toContain('shortsecretvalue');
  });

  it('reads centre and staff secrets by centre id', () => {
    const s = loadIngressSettings({
      TRUSTED_PROXY_HOPS: '1',
      INGRESS_MODE: 'code',
      INGRESS_SECRET_AUSTIN_A: secret,
      STAFF_SECRET_AUSTIN_A: secret,
    });
    expect([...s.centreSecrets.keys()]).toEqual(['AUSTIN_A']);
    expect([...s.staffSecrets.keys()]).toEqual(['AUSTIN_A']);
  });

  it('refuses values outside a sane range', () => {
    for (const bad of [
      { FAIL_VELOCITY_LIMIT: '100000' },
      { ROTATION_WINDOW_S: '1' },
      { OFF_ALLOWLIST_FACTOR: '5' },
      { PER_CODE_CAP: '0' },
    ]) {
      expect(() => loadIngressSettings({ TRUSTED_PROXY_HOPS: '1', ...bad })).toThrow(/must be a number from/);
    }
  });

  it('refuses to start when TRUSTED_PROXY_HOPS is unset, empty, fractional or out of range', () => {
    expect(() => loadIngressSettings({})).toThrow(/TRUSTED_PROXY_HOPS must be set/);
    expect(() => loadIngressSettings({ TRUSTED_PROXY_HOPS: '' })).toThrow(/must be set/);
    for (const bad of ['1.5', 'two', '-1', '6']) {
      expect(() => loadIngressSettings({ TRUSTED_PROXY_HOPS: bad })).toThrow(/whole number/);
    }
    expect(loadIngressSettings({ TRUSTED_PROXY_HOPS: '0' }).trustedProxyHops).toBe(0);
  });

  it('rejects an unknown mode', () => {
    expect(() => loadIngressSettings({ TRUSTED_PROXY_HOPS: '1', INGRESS_MODE: 'open' })).toThrow(/INGRESS_MODE/);
  });
});

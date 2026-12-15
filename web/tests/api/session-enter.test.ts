// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
/**
 * Black-box tests for POST /api/session/enter and the gates on
 * /api/workflow/start and /api/intake. Fake secrets only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

let _cookies: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: vi.fn(() =>
    Promise.resolve({
      get: (name: string) => (_cookies[name] ? { name, value: _cookies[name] } : undefined),
      set: vi.fn((name: string, value: string) => void (_cookies[name] = value)),
      delete: vi.fn(),
      has: (name: string) => name in _cookies,
    }),
  ),
}));
vi.mock('@/lib/kvr-runner', () => ({
  startRun: vi.fn(),
  getRunIdForSession: vi.fn().mockReturnValue(undefined),
  terminateRun: vi.fn(),
  addController: vi.fn(),
  removeController: vi.fn(),
  formatSseEvent: vi.fn(),
  activeRuns: new Map(),
}));
vi.mock('@/lib/kvr-checker', () => ({
  resolveKvr: vi.fn().mockReturnValue('/usr/local/bin/kvr'),
  checkKvrVersion: vi.fn(),
  checkCmsApiKey: vi.fn().mockReturnValue(true),
  logStartupChecks: vi.fn(),
}));

import { POST as enter } from '@/app/api/session/enter/route';
import { POST as start } from '@/app/api/workflow/start/route';
import { POST as intakePost, GET as intakeGet } from '@/app/api/intake/route';
import { POST as staffAllow } from '@/app/api/staff/allow/route';
import { deriveCode, _resetIngressGuard } from '@/lib/ingress';
import { sessionStore } from '@/lib/session-store';
import { resolveKvr } from '@/lib/kvr-checker';
import { getRunIdForSession } from '@/lib/kvr-runner';

const SECRET = 'route-test-secret-0123456789abcdef0123456789abcdef';
const STAFF = 'route-test-staff-0123456789abcdef0123456789abcdef';
const window = () => Math.floor(Date.now() / 1000 / 600);
const goodCode = () => deriveCode(SECRET, window());

function enterReq(code: unknown, ip = '10.0.0.1', cookie?: string): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-forwarded-for': ip };
  if (cookie) headers.Cookie = `session=${cookie}`;
  return new Request('http://localhost/api/session/enter', {
    method: 'POST',
    headers,
    body: JSON.stringify({ code }),
  });
}

function staffReq(body: object): Request {
  return new Request('http://localhost/api/staff/allow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.9.9.9' },
    body: JSON.stringify(body),
  });
}

let logged: string[] = [];

beforeEach(() => {
  _cookies = {};
  logged = [];
  vi.mocked(resolveKvr).mockReturnValue('/usr/local/bin/kvr');
  vi.mocked(getRunIdForSession).mockReturnValue(undefined);
  process.env.INGRESS_MODE = 'code';
  process.env.TRUSTED_PROXY_HOPS = '1';
  process.env.INGRESS_SECRET_AUSTIN_A = SECRET;
  process.env.STAFF_SECRET_AUSTIN_A = STAFF;
  _resetIngressGuard();
  const sink = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
  vi.spyOn(console, 'log').mockImplementation(sink);
  vi.spyOn(console, 'error').mockImplementation(sink);
  vi.spyOn(console, 'warn').mockImplementation(sink);
  vi.spyOn(console, 'info').mockImplementation(sink);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.INGRESS_MODE;
  delete process.env.TRUSTED_PROXY_HOPS;
  delete process.env.INGRESS_SECRET_AUSTIN_A;
  delete process.env.STAFF_SECRET_AUSTIN_A;
  _resetIngressGuard();
});

describe('POST /api/session/enter', () => {
  it('admits a valid code, sets the session cookie and marks the session entered', async () => {
    const res = await enter(enterReq(goodCode()));
    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Cookie')).toMatch(/^session=[0-9a-f-]{36};/);
    const id = res.headers.get('Set-Cookie')!.match(/session=([^;]+)/)![1];
    expect(sessionStore.get(id)?.entered).toBe(true);
  });

  it('refuses a wrong code with 401, leaves a planted session not entered and creates no session', async () => {
    sessionStore.create('sess-x');
    const res = await enter(enterReq('WRONGCODE1', '10.0.0.1', 'sess-x'));
    expect(res.status).toBe(401);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(sessionStore.get('sess-x')?.entered).toBeFalsy();
  });

  it('issues a new session id on entry and drops the id sent with the request', async () => {
    sessionStore.create('planted');
    const res = await enter(enterReq(goodCode(), '10.0.0.1', 'planted'));
    const id = res.headers.get('Set-Cookie')!.match(/session=([^;]+)/)![1];
    expect(id).not.toBe('planted');
    expect(sessionStore.get('planted')).toBeNull();
    expect(sessionStore.get(id)?.entered).toBe(true);
  });

  it('spoofed X-Forwarded-For: a client-chosen first value does not get an allowlisted address in deny-default', async () => {
    process.env.INGRESS_MODE = 'deny-default';
    _resetIngressGuard();
    await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: STAFF, address: '10.1.1.1' }));
    // The trusted proxy appends the real address (203.0.113.9) last; the client wrote 10.1.1.1 first.
    const spoof = await enter(enterReq(goodCode(), '10.1.1.1, 203.0.113.9'));
    expect(spoof.status).toBe(401);
    const real = await enter(enterReq(goodCode(), '203.0.113.5, 10.1.1.1'));
    expect(real.status).toBe(200);
  });

  it('spoofed X-Forwarded-For: changing the first value does not avoid the off-allowlist alert', async () => {
    await enter(enterReq(goodCode(), 'a, 203.0.113.9'));
    logged = [];
    await enter(enterReq(goodCode(), 'b, 203.0.113.9'));
    expect(logged.map((l) => JSON.parse(l)).filter((l) => l.event === 'ingress_alert')).toHaveLength(0); // same real address, deduplicated
    await enter(enterReq(goodCode(), 'c, 203.0.113.10'));
    expect(logged.map((l) => JSON.parse(l)).filter((l) => l.event === 'ingress_alert')).toHaveLength(1);
  });

  it('rejects a malformed body with 400', async () => {
    expect((await enter(enterReq(12345))).status).toBe(400);
    expect((await enter(enterReq('x'.repeat(65)))).status).toBe(400);
  });

  it('after 6 bad codes in 60 s the next attempt gets 429 with Retry-After', async () => {
    for (let i = 0; i < 6; i++) expect((await enter(enterReq('BADCODE' + i))).status).toBe(401);
    const res = await enter(enterReq(goodCode(), '192.0.2.5'));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('a valid code from an off-allowlist address emits the alert event with the address', async () => {
    await enter(enterReq(goodCode(), '203.0.113.9'));
    const alerts = logged.map((l) => JSON.parse(l)).filter((l) => l.event === 'ingress_alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      channel: 'alert',
      alertType: 'off_allowlist_valid_code',
      alertState: 'OPEN',
      centreId: 'AUSTIN_A',
      address: '203.0.113.9',
    });
  });

  it('never writes the code or the address into the access log or any other line but the alert', async () => {
    const code = goodCode();
    await enter(enterReq(code, '203.0.113.9'));
    await enter(enterReq('WRONGCODE1', '203.0.113.77'));
    const all = logged.join('\n');
    expect(all).not.toContain(code);
    expect(all).not.toContain('WRONGCODE1');
    const access = logged.map((l) => JSON.parse(l)).filter((l) => l.event === 'ingress_attempt');
    expect(access).toHaveLength(2);
    for (const line of access) {
      expect(Object.keys(line).sort()).toEqual(
        ['channel', 'codeWindow', 'centreId', 'event', 'level', 'networkClass', 'outcome', 'route', 'sessionHash', 'time']
          .filter((k) => k in line)
          .sort(),
      );
      expect(JSON.stringify(line)).not.toContain('203.0.113');
    }
    // The address appears only on the alert line.
    const withAddress = logged.filter((l) => l.includes('203.0.113.9'));
    expect(withAddress.every((l) => JSON.parse(l).event === 'ingress_alert')).toBe(true);
  });

  it('fails closed with 500 when code mode has no secret', async () => {
    delete process.env.INGRESS_SECRET_AUSTIN_A;
    _resetIngressGuard();
    expect((await enter(enterReq('ANYTHING12'))).status).toBe(500);
  });
});

describe('gates', () => {
  async function entered(): Promise<string> {
    const res = await enter(enterReq(goodCode(), '10.0.0.1'));
    const id = res.headers.get('Set-Cookie')!.match(/session=([^;]+)/)![1];
    _cookies.session = id;
    return id;
  }

  it('/api/workflow/start refuses a session that has not entered', async () => {
    sessionStore.create('anon-1');
    _cookies.session = 'anon-1';
    const res = await start(
      new Request('http://localhost/api/workflow/start', { method: 'POST', headers: { Cookie: 'session=anon-1' }, body: '{}' }),
    );
    expect(res.status).toBe(403);
  });

  it('/api/workflow/start refuses a request with no session', async () => {
    const res = await start(new Request('http://localhost/api/workflow/start', { method: 'POST', body: '{}' }));
    expect(res.status).toBe(403);
  });

  it('/api/workflow/start passes the gate for an entered session (then stops at the Tier 1 check)', async () => {
    const id = await entered();
    const res = await start(
      new Request('http://localhost/api/workflow/start', { method: 'POST', headers: { Cookie: `session=${id}` }, body: '{}' }),
    );
    expect(res.status).toBe(422);
  });

  it('/api/intake POST and GET refuse a session that has not entered', async () => {
    sessionStore.create('anon-2');
    const headers = { 'Content-Type': 'application/json', Cookie: 'session=anon-2' };
    const post = await intakePost(
      new Request('http://localhost/api/intake', { method: 'POST', headers, body: JSON.stringify({ message: 'hi' }) }),
    );
    expect(post.status).toBe(403);
    const get = await intakeGet(new Request('http://localhost/api/intake', { headers }));
    expect(get.status).toBe(403);
  });

  it('/api/intake accepts an entered session', async () => {
    const id = await entered();
    const res = await intakePost(
      new Request('http://localhost/api/intake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `session=${id}` },
        body: JSON.stringify({ message: 'My ZIP is 77001' }),
      }),
    );
    expect(res.status).toBe(200);
  });
});

describe('POST /api/staff/allow', () => {
  it('refuses a wrong staff secret and logs the use without the secret', async () => {
    const res = await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: 'nope', address: '203.0.113.9' }));
    expect(res.status).toBe(401);
    expect(logged.join('\n')).not.toContain('nope');
    expect(logged.map((l) => JSON.parse(l)).some((l) => l.event === 'ingress_staff_use')).toBe(true);
  });

  it('returns 400 for the address "unknown" and for an alert that carries it, and allowlists nothing', async () => {
    expect((await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: STAFF, address: 'unknown' }))).status).toBe(400);
    // A caller with no usable address (header missing) raises an alert holding 'unknown'.
    process.env.INGRESS_MODE = 'deny-default';
    _resetIngressGuard();
    const noHeader = new Request('http://localhost/api/session/enter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: goodCode() }),
    });
    await enter(noHeader);
    const alert = logged.map((l) => JSON.parse(l)).find((l) => l.event === 'ingress_alert' && l.alertType === 'off_allowlist_valid_code');
    expect(alert.address).toBe('unknown');
    const res = await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: STAFF, alertId: alert.alertId }));
    expect(res.status).toBe(400);
    const again = await enter(
      new Request('http://localhost/api/session/enter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: goodCode() }),
      }),
    );
    expect(again.status).toBe(401);
  });

  it('an unknown or huge centreId gets 400 and nothing is logged or alerted', async () => {
    for (const centreId of ['NOPE', 'x'.repeat(100_000)]) {
      logged = [];
      const res = await staffAllow(staffReq({ centreId, staffSecret: 'whatever' }));
      expect(res.status).toBe(400);
      expect(logged).toEqual([]);
    }
  });

  it('limits failed staff-secret tries per centre and caller address with 429, and no centre lockout', async () => {
    for (let i = 0; i < 6; i++) {
      expect((await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: 'bad' + i }))).status).toBe(401);
    }
    expect((await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: STAFF }))).status).toBe(429);
    const other = new Request('http://localhost/api/staff/allow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.8.8.8' },
      body: JSON.stringify({ centreId: 'AUSTIN_A', staffSecret: STAFF, address: '203.0.113.9' }),
    });
    expect((await staffAllow(other)).status).toBe(200);
  });

  it('logs each allowlist addition on the alert channel with centre, address and time', async () => {
    await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: STAFF, address: '203.0.113.9' }));
    const line = logged.map((l) => JSON.parse(l)).find((l) => l.event === 'ingress_allowlist_add');
    expect(line).toMatchObject({ channel: 'alert', centreId: 'AUSTIN_A', address: '203.0.113.9' });
    expect(Number.isNaN(Date.parse(line.time))).toBe(false);
    expect(logged.join('\n')).not.toContain(STAFF);
  });

  it('adds an address so the next entry from it raises no alert', async () => {
    const ok = await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: STAFF, address: '203.0.113.9' }));
    expect(ok.status).toBe(200);
    logged = [];
    await enter(enterReq(goodCode(), '203.0.113.9'));
    expect(logged.map((l) => JSON.parse(l)).filter((l) => l.event === 'ingress_alert')).toHaveLength(0);
    expect(logged.join('\n')).not.toContain(STAFF);
  });

  it('confirms an open alert, which adds its address', async () => {
    await enter(enterReq(goodCode(), '203.0.113.50'));
    const alert = logged.map((l) => JSON.parse(l)).find((l) => l.event === 'ingress_alert' && l.alertType === 'off_allowlist_valid_code');
    const res = await staffAllow(staffReq({ centreId: 'AUSTIN_A', staffSecret: STAFF, alertId: alert.alertId }));
    expect(res.status).toBe(200);
    expect((await res.json()).state).toBe('CONFIRMED-LEGITIMATE');
    logged = [];
    await enter(enterReq(goodCode(), '203.0.113.50'));
    expect(logged.map((l) => JSON.parse(l)).filter((l) => l.event === 'ingress_alert')).toHaveLength(0);
  });
});

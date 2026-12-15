//
// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
//

/**
 * POST /api/session/enter
 *
 * Body: { code: string }. The code travels in the body only, never in a URL or
 * header, and is never logged. On a valid code a new entered session is created and its
 * cookie issued; a refused try creates no session.
 *
 * Returns 200 { ok: true }, 401 { error } for an invalid or denied code,
 * 429 { error, retryAfterS } with Retry-After when rate-limited,
 * 400 for a malformed body, 500 when ingress settings are invalid (fails closed).
 */

import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { createHash, randomUUID } from 'crypto';
import { sessionStore, SESSION_TTL_MS } from '@/lib/session-store';
import { getIngressGuard, callerAddress } from '@/lib/ingress';
import { logDiagnostic, logAlert } from '@/lib/telemetry';

const COOKIE_NAME = 'session';
const COOKIE_MAX_AGE_SEC = SESSION_TTL_MS / 1000;

export async function POST(req: Request): Promise<Response> {
  const origin = req.headers.get('Origin');
  const host = req.headers.get('Host');
  if (origin && host && origin !== `https://${host}` && origin !== `http://${host}`) {
    return NextResponse.json({ error: 'CSRF check failed' }, { status: 403 });
  }

  let code: unknown;
  try {
    code = ((await req.json()) as { code?: unknown })?.code;
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  if (typeof code !== 'string' || code.length === 0 || code.length > 64) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  let guard;
  try {
    guard = getIngressGuard();
  } catch {
    logDiagnostic('ingress_misconfigured', { route: '/api/session/enter', ok: false }, 'error');
    return NextResponse.json({ error: 'Entry unavailable' }, { status: 500 });
  }

  const rawCookie = req.headers.get('cookie') ?? '';
  const match = rawCookie.match(/(?:^|;\s*)session=([^;]+)/);
  const cookieStore = await cookies();
  const oldId = match?.[1] ?? cookieStore.get(COOKIE_NAME)?.value;

  const address = callerAddress(req, guard.settings.trustedProxyHops);
  const result = guard.attempt(code, address);
  for (const a of guard.takeClosedSummaries()) {
    logAlert('ingress_alert', {
      time: new Date().toISOString(),
      alertId: a.id,
      alertType: a.type,
      alertState: a.state,
      centreId: a.centreId,
      address: a.address,
      capType: a.capType,
      suppressed: a.suppressed,
    });
  }

  // The access line: no code, no address, no applicant data. A refused try makes no session.
  logDiagnostic('ingress_attempt', {
    time: new Date().toISOString(),
    route: '/api/session/enter',
    centreId: result.centreId,
    codeWindow: result.codeWindow,
    outcome: result.outcome,
    networkClass: result.networkClass,
    sessionHash: oldId ? createHash('sha256').update(oldId).digest('hex') : undefined,
  });
  for (const a of result.alerts) {
    logAlert('ingress_alert', {
      time: new Date(a.raisedAt).toISOString(),
      alertId: a.id,
      alertType: a.type,
      alertState: a.state,
      centreId: a.centreId,
      address: a.address,
      capType: a.capType,
      suppressed: a.suppressed,
    });
  }

  if (result.outcome === 'rate-limited') {
    const res = NextResponse.json(
      { error: 'Too many tries. Wait and try again.', retryAfterS: result.retryAfterS },
      { status: 429 },
    );
    res.headers.set('Retry-After', String(result.retryAfterS ?? 10));
    return res;
  }
  if (result.outcome !== 'valid') {
    return NextResponse.json({ error: 'Code not accepted' }, { status: 401 });
  }

  // Entry always issues a new session id; any earlier id is dropped, so a cookie planted
  // before entry cannot be used after it.
  if (oldId) sessionStore.delete(oldId);
  const newSessionId = randomUUID();
  sessionStore.create(newSessionId);
  sessionStore.update(newSessionId, { entered: true, centreId: result.centreId });
  const res = NextResponse.json({ ok: true });
  res.headers.set(
    'Set-Cookie',
    `${COOKIE_NAME}=${newSessionId}; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE_SEC}; Path=/`,
  );
  return res;
}

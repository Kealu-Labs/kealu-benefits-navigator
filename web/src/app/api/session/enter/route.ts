//
// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
//

/**
 * POST /api/session/enter
 *
 * Body: { code: string }. The code travels in the body only, never in a URL or
 * header, and is never logged. On a valid code the session is marked entered.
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

  const cookieStore = await cookies();
  const rawCookie = req.headers.get('cookie') ?? '';
  const match = rawCookie.match(/(?:^|;\s*)session=([^;]+)/);
  const cookieValue = match?.[1] ?? cookieStore.get(COOKIE_NAME)?.value;
  let session = cookieValue ? sessionStore.get(cookieValue) : null;
  let newSessionId: string | undefined;
  if (!session) {
    newSessionId = randomUUID();
    session = sessionStore.create(newSessionId);
  }

  const address = callerAddress(req);
  const result = guard.attempt(code, address);

  // The access line: no code, no address, no applicant data.
  logDiagnostic('ingress_attempt', {
    route: '/api/session/enter',
    centreId: result.centreId,
    codeWindow: result.codeWindow,
    outcome: result.outcome,
    networkClass: result.networkClass,
    sessionHash: createHash('sha256').update(session.sessionId).digest('hex'),
  });
  for (const a of result.alerts) {
    logAlert('ingress_alert', {
      alertId: a.id,
      alertType: a.type,
      alertState: a.state,
      centreId: a.centreId,
      address: a.address,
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

  sessionStore.update(session.sessionId, { entered: true, centreId: result.centreId });
  const res = NextResponse.json({ ok: true });
  if (newSessionId) {
    res.headers.set(
      'Set-Cookie',
      `${COOKIE_NAME}=${newSessionId}; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE_SEC}; Path=/`,
    );
  }
  return res;
}

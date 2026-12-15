//
// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
//

/**
 * POST /api/staff/allow
 *
 * Body: { centreId, staffSecret, address?, alertId? }. Adds an address to the
 * allowlist with the configured expiry. With `alertId`, confirms that alert
 * as CONFIRMED-LEGITIMATE and adds its address. Use of this route is logged
 * and alerted like an entry. The staff secret is never logged.
 *
 * Not built here: the SUSPECT state (rotating secrets and ending a centre's
 * sessions) and NO-ACTION; secops performs those out of band.
 */

import { NextResponse } from 'next/server';
import { getIngressGuard, callerAddress } from '@/lib/ingress';
import { logDiagnostic, logAlert } from '@/lib/telemetry';

export async function POST(req: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const { centreId, staffSecret, address, alertId } = body;
  if (typeof centreId !== 'string' || typeof staffSecret !== 'string' || staffSecret.length > 256) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  let guard;
  try {
    guard = getIngressGuard();
  } catch {
    return NextResponse.json({ error: 'Unavailable' }, { status: 500 });
  }

  const caller = callerAddress(req);
  const ok = guard.checkStaffSecret(centreId, staffSecret);
  logDiagnostic('ingress_staff_use', {
    route: '/api/staff/allow',
    centreId,
    outcome: ok ? 'valid' : 'invalid',
  });
  const a = guard.raiseStaffAlert(centreId, caller);
  if (a) {
    logAlert('ingress_alert', {
      alertId: a.id,
      alertType: a.type,
      alertState: a.state,
      centreId,
      address: caller,
    });
  }
  if (!ok) return NextResponse.json({ error: 'Not accepted' }, { status: 401 });

  if (typeof alertId === 'string') {
    const alert = guard.getAlert(alertId);
    if (!alert || alert.centreId !== centreId || !guard.confirmLegitimate(alertId)) {
      return NextResponse.json({ error: 'Alert not found or not open' }, { status: 404 });
    }
    return NextResponse.json({ ok: true, state: 'CONFIRMED-LEGITIMATE' });
  }
  if (typeof address !== 'string' || address.length === 0 || address.length > 64) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  guard.allowAddress(address);
  return NextResponse.json({ ok: true });
}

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
import { getIngressGuard, callerAddress, UNKNOWN_ADDRESS } from '@/lib/ingress';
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

  // Nothing the caller chose is logged, stored or alerted until the centre id is one we configured.
  if (!guard.isKnownStaffCentre(centreId)) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  const caller = callerAddress(req, guard.settings.trustedProxyHops);
  const check = guard.checkStaffSecret(centreId, staffSecret, caller);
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
  logDiagnostic('ingress_staff_use', {
    time: new Date().toISOString(),
    route: '/api/staff/allow',
    centreId,
    outcome: check === 'ok' ? 'valid' : check === 'limited' ? 'rate-limited' : 'invalid',
  });
  const a = guard.raiseStaffAlert(centreId, caller, check === 'ok');
  if (a) {
    logAlert('ingress_alert', {
      time: new Date(a.raisedAt).toISOString(),
      alertId: a.id,
      alertType: a.type,
      alertState: a.state,
      centreId,
      address: caller,
      capType: a.capType,
      suppressed: a.suppressed,
    });
  }
  if (check === 'limited') {
    return NextResponse.json({ error: 'Too many tries. Wait and try again.' }, { status: 429 });
  }
  if (check !== 'ok') return NextResponse.json({ error: 'Not accepted' }, { status: 401 });

  const added = (alertId: string | undefined, address: string, state?: string) =>
    logAlert('ingress_allowlist_add', {
      time: new Date().toISOString(),
      alertId,
      alertState: state,
      centreId,
      address,
    });

  if (typeof alertId === 'string') {
    const alert = guard.getAlert(alertId);
    if (alert?.address === UNKNOWN_ADDRESS) {
      return NextResponse.json({ error: 'Alert has no usable address' }, { status: 400 });
    }
    if (!alert || alert.centreId !== centreId || !guard.confirmLegitimate(alertId)) {
      return NextResponse.json({ error: 'Alert not found or not open' }, { status: 404 });
    }
    added(alertId, alert.address, 'CONFIRMED-LEGITIMATE');
    return NextResponse.json({ ok: true, state: 'CONFIRMED-LEGITIMATE' });
  }
  if (typeof address !== 'string' || address.length === 0 || address.length > 64 || address === UNKNOWN_ADDRESS) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  if (!guard.allowAddress(centreId, address)) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  added(undefined, address);
  return NextResponse.json({ ok: true });
}

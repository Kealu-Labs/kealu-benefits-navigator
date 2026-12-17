//
// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
//

/**
 * Entry-code helpers for the pilot entry page.
 *
 * The per-centre code arrives in the URL fragment (`/enter#<code>` or `/enter#code=<code>`).
 * A fragment is never sent to a server, so it stays out of access logs and Referer headers.
 */

/** Longest code the enter route accepts. */
const MAX_CODE_LENGTH = 64;

/** Extract the code from a location hash, or null when none is usable. */
export function codeFromHash(hash: string): string | null {
  let raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw.startsWith('code=')) raw = raw.slice('code='.length);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null;
  }
  raw = raw.trim();
  if (raw.length === 0 || raw.length > MAX_CODE_LENGTH) return null;
  return raw;
}

export type EntryOutcome =
  | { kind: 'entered' }
  | { kind: 'invalid' }
  | { kind: 'wait'; retryAfterS: number }
  | { kind: 'unavailable' };

/** Post the code in the request body and map the response to an outcome. */
export async function submitCode(
  code: string,
  doFetch: typeof fetch = fetch,
): Promise<EntryOutcome> {
  let res: Response;
  try {
    res = await doFetch('/api/session/enter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      credentials: 'same-origin',
      redirect: 'error',
    });
  } catch {
    return { kind: 'unavailable' };
  }
  if (res.status === 200) {
    try {
      const body = (await res.json()) as { ok?: unknown };
      if (body?.ok === true) return { kind: 'entered' };
    } catch {
      /* fall through */
    }
    return { kind: 'unavailable' };
  }
  if (res.status === 401 || res.status === 400) return { kind: 'invalid' };
  if (res.status === 429) {
    let retryAfterS = Number(res.headers.get('Retry-After'));
    if (!Number.isFinite(retryAfterS) || retryAfterS <= 0) retryAfterS = 10;
    return { kind: 'wait', retryAfterS };
  }
  return { kind: 'unavailable' };
}

/**
 * Whether the visitor already holds a session with intake progress. Entering again would delete
 * it, so the check guards a destructive step and fails closed: any failure reads 'unknown', and
 * the page then submits nothing.
 */
export async function hasProgress(doFetch: typeof fetch = fetch): Promise<'progress' | 'none' | 'unknown'> {
  try {
    const res = await doFetch('/api/session', { credentials: 'same-origin' });
    if (res.status !== 200) return 'unknown';
    const b = (await res.json()) as { exists?: unknown; messages?: unknown; runId?: unknown };
    if (typeof b.exists !== 'boolean' || !Array.isArray(b.messages)) return 'unknown';
    return b.exists && (b.messages.length > 0 || !!b.runId) ? 'progress' : 'none';
  } catch {
    return 'unknown';
  }
}

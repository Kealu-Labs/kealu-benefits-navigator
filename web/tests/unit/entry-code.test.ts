import { describe, it, expect } from 'vitest';
import { codeFromHash, hasProgress, submitCode } from '@/lib/entry-code';

const resp = (status: number, headers: Record<string, string> = {}, body = '{}') =>
  (async () => new Response(body, { status, headers })) as unknown as typeof fetch;
const OK = '{"ok":true}';

describe('codeFromHash', () => {
  it('reads a bare fragment and a code= fragment', () => {
    expect(codeFromHash('#ABCDEFGHIJ')).toBe('ABCDEFGHIJ');
    expect(codeFromHash('#code=ABCDEFGHIJ')).toBe('ABCDEFGHIJ');
  });
  it('refuses empty, over-long and malformed fragments', () => {
    expect(codeFromHash('')).toBeNull();
    expect(codeFromHash('#')).toBeNull();
    expect(codeFromHash('#' + 'A'.repeat(65))).toBeNull();
    expect(codeFromHash('#%E0%A4%A')).toBeNull();
  });
});

describe('codeFromHash decoding', () => {
  it('trims whitespace and decodes percent-encoding once', () => {
    expect(codeFromHash('#%20ABC%20')).toBe('ABC');
    expect(codeFromHash('#code=A%2FB')).toBe('A/B');
    expect(codeFromHash('#%2541')).toBe('%41');
    expect(codeFromHash('#%20%20')).toBeNull();
  });
});

describe('submitCode', () => {
  it('treats a 2xx that is not {ok:true} as unavailable', async () => {
    expect(await submitCode('x', resp(200, {}, '{}'))).toEqual({ kind: 'unavailable' });
    expect(await submitCode('x', resp(200, {}, '<html>'))).toEqual({ kind: 'unavailable' });
    expect(await submitCode('x', resp(204, {}, ''))).toEqual({ kind: 'unavailable' });
  });
  it('posts the code in the JSON body, not the URL', async () => {
    let seen: { url?: string; init?: RequestInit } = {};
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(OK, { status: 200 });
    }) as unknown as typeof fetch;
    expect(await submitCode('SECRETCODE', f)).toEqual({ kind: 'entered' });
    expect(seen.url).toBe('/api/session/enter');
    expect(seen.url).not.toContain('SECRETCODE');
    expect(seen.init?.body).toBe(JSON.stringify({ code: 'SECRETCODE' }));
    expect(seen.init?.redirect).toBe('error');
  });
  it('maps 401, 429 and a network failure', async () => {
    expect(await submitCode('x', resp(401))).toEqual({ kind: 'invalid' });
    expect(await submitCode('x', resp(429, { 'Retry-After': '10' }))).toEqual({ kind: 'wait', retryAfterS: 10 });
    expect(await submitCode('x', resp(500))).toEqual({ kind: 'unavailable' });
    expect(await submitCode('x', resp(400))).toEqual({ kind: 'invalid' });
    expect(await submitCode('x', resp(403))).toEqual({ kind: 'unavailable' });
    expect(await submitCode('x', resp(429, { 'Retry-After': '600' }))).toEqual({ kind: 'wait', retryAfterS: 600 });
    expect(await submitCode('x', resp(429))).toEqual({ kind: 'wait', retryAfterS: 10 });
    const boom = (async () => { throw new Error('net'); }) as unknown as typeof fetch;
    expect(await submitCode('x', boom)).toEqual({ kind: 'unavailable' });
  });
});

describe('hasProgress', () => {
  const j = (o: unknown, status = 200) => resp(status, {}, JSON.stringify(o));
  it('reads progress, none, and the real /api/session shape', async () => {
    const real = { exists: true, currentTier: 1, messages: [{ role: 'user' }], runId: null, runStatus: 'idle' };
    expect(await hasProgress(j(real))).toBe('progress');
    expect(await hasProgress(j({ ...real, messages: [], runId: 'r1' }))).toBe('progress');
    expect(await hasProgress(j({ ...real, messages: [] }))).toBe('none');
    expect(await hasProgress(j({ ...real, exists: false }))).toBe('none');
  });
  it('fails closed: an error status, a bad body or a network failure is unknown', async () => {
    expect(await hasProgress(j({}, 500))).toBe('unknown');
    expect(await hasProgress(j({}))).toBe('unknown');
    expect(await hasProgress(resp(200, {}, '<html>'))).toBe('unknown');
    const boom = (async () => { throw new Error('net'); }) as unknown as typeof fetch;
    expect(await hasProgress(boom)).toBe('unknown');
  });
});

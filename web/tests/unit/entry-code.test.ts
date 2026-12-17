import { describe, it, expect } from 'vitest';
import { codeFromHash, submitCode } from '@/lib/entry-code';

const resp = (status: number, headers: Record<string, string> = {}) =>
  (async () => new Response('{}', { status, headers })) as unknown as typeof fetch;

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

describe('submitCode', () => {
  it('posts the code in the JSON body, not the URL', async () => {
    let seen: { url?: string; init?: RequestInit } = {};
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    expect(await submitCode('SECRETCODE', f)).toEqual({ kind: 'entered' });
    expect(seen.url).toBe('/api/session/enter');
    expect(seen.url).not.toContain('SECRETCODE');
    expect(seen.init?.body).toBe(JSON.stringify({ code: 'SECRETCODE' }));
  });
  it('maps 401, 429 and a network failure', async () => {
    expect(await submitCode('x', resp(401))).toEqual({ kind: 'invalid' });
    expect(await submitCode('x', resp(429, { 'Retry-After': '10' }))).toEqual({ kind: 'wait', retryAfterS: 10 });
    expect(await submitCode('x', resp(500))).toEqual({ kind: 'unavailable' });
    const boom = (async () => { throw new Error('net'); }) as unknown as typeof fetch;
    expect(await submitCode('x', boom)).toEqual({ kind: 'unavailable' });
  });
});

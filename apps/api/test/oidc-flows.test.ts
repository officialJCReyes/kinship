// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The sign-ins under way (step 56a, ADR 0044): kept in memory, bounded, used once, 10 minutes. A flood from one address is
// stopped by its own start limiter and evicts only the oldest flows (its own first), so another browser's fresh sign-in
// survives. Time-dependent: run at T0 and a year either side, on the api's clock (the one clock these use).
import { describe, expect, it } from 'vitest';
import { FlowStore, readGroups, safeReturnPath } from '../src/auth/oidc.js';
import { createLimiters } from '../src/app.js';
import { createTestApp, CSRF } from './helpers/app.js';
import { createMockProvider, mockOidcService } from './helpers/mock-oidc.js';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const YEAR = 365 * 24 * 60 * 60 * 1000;
const flow = (ip: string) => ({ state: 's', nonce: 'n', verifier: 'v', returnTo: '/', inviteTokenHash: null, ip });

describe.each([
  ['T0', T0],
  ['a year before', T0 - YEAR],
  ['a year after', T0 + YEAR],
])('the flow store at %s', (_label, start) => {
  it('keeps a flow for 10 minutes, gives it once, and keys it by a hash of the cookie', () => {
    let now = start;
    const store = new FlowStore({ now: () => now });
    const cookie = store.add(flow('192.0.2.1'));
    expect(store.take(cookie)).toMatchObject({ state: 's', createdAt: start });
    expect(store.take(cookie)).toBeUndefined();
    const late = store.add(flow('192.0.2.1'));
    now += 10 * 60 * 1000;
    expect(store.take(late)).toBeUndefined();
    expect(store.take(undefined)).toBeUndefined();
    expect(store.take('x'.repeat(500))).toBeUndefined();
  });

  it('drops expired flows first, then the oldest of the same address, then the oldest overall', () => {
    let now = start;
    const store = new FlowStore({ now: () => now, maxFlows: 5, perIpFlows: 3 });
    const old = store.add(flow('192.0.2.9'));
    now += 11 * 60 * 1000;
    const fresh = store.add(flow('192.0.2.2'));
    expect(store.size).toBe(1); // the expired one went
    expect(store.take(old)).toBeUndefined();
    // A flood from one address: only its own oldest are pushed out, never another browser's fresh flow.
    const flood = Array.from({ length: 50 }, () => store.add(flow('198.51.100.7')));
    expect(store.size).toBe(4);
    expect(store.take(flood.at(-1))).toBeDefined();
    expect(store.take(flood[0])).toBeUndefined();
    expect(store.take(fresh)).toBeDefined();
    // Past maxFlows (many addresses), the oldest overall goes first.
    const many = Array.from({ length: 6 }, (_, i) => store.add(flow(`203.0.113.${i}`)));
    expect(store.size).toBe(5);
    expect(store.take(many[0])).toBeUndefined();
    expect(store.take(many[5])).toBeDefined();
  });
});

describe('POST /api/auth/oidc/start, flooded', () => {
  it('blocks an address after 30 starts in 15 minutes, while another address still signs in', async () => {
    const provider = await createMockProvider();
    let now = T0;
    const limiters = createLimiters(() => now);
    const t = await createTestApp({ oidc: mockOidcService(provider, { now: () => now }), limiters, now: () => now });
    try {
      const start = (ip: string) =>
        t.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {}, headers: CSRF, remoteAddress: ip });
      for (let i = 0; i < 30; i += 1) expect((await start('198.51.100.7')).statusCode).toBe(200);
      const blocked = await start('198.51.100.7');
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toMatchObject({ error: 'rate_limited' });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect((await start('192.0.2.2')).statusCode).toBe(200);
      now += 15 * 60 * 1000 + 1;
      expect((await start('198.51.100.7')).statusCode).toBe(200);
    } finally {
      await t.close();
    }
  });
});

describe('safeReturnPath and readGroups', () => {
  it('keeps a path of this site and nothing else', () => {
    expect(safeReturnPath('/people/abc?x=1#top')).toBe('/people/abc?x=1#top');
    for (const bad of [
      undefined,
      3,
      '',
      'people',
      '//evil.example',
      '/\\evil',
      'https://evil.example',
      '/api/x',
      '/login',
    ]) {
      expect(safeReturnPath(bad)).toBe('/');
    }
    expect(safeReturnPath('/a\u0000b')).toBe('/');
    expect(safeReturnPath(`/${'a'.repeat(600)}`)).toBe('/');
  });

  it('reads a list or a single string, and nothing else', () => {
    expect(readGroups(['kinship-members', 3, '', 'Kinship-Members'])).toEqual(['kinship-members', 'Kinship-Members']);
    expect(readGroups('kinship-users')).toEqual(['kinship-users']);
    expect(readGroups('')).toEqual([]);
    expect(readGroups({ name: 'x' })).toEqual([]);
    expect(readGroups(undefined)).toEqual([]);
  });
});

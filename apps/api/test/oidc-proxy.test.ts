// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The api reaches the provider through HTTPS_PROXY (step 56, ADR 0044), the same way the update check does (ADR 0015):
// useProxyFromEnv() turns on Node's own proxy support, and openid-client uses Node's fetch. Proved like the update check's
// proxy test: a fake proxy that records the CONNECT and refuses it, in a child process with its own environment. No real
// provider and no network: the issuer is a .invalid name that only the fake proxy ever sees.
import { execFile } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

describe('single sign-on and HTTPS_PROXY', () => {
  it('sends discovery through the proxy (a CONNECT to the issuer), and not when it is unset', async () => {
    const connects: string[] = [];
    const proxy = createNetServer((socket) => {
      socket.once('data', (data) => {
        connects.push(data.toString('utf8').split('\r\n')[0] ?? '');
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    const script = `
      import { useProxyFromEnv } from './src/updates/proxy.ts';
      import { createOidcService } from './src/auth/oidc.ts';
      const used = useProxyFromEnv();
      const oidc = createOidcService({
        config: { enabled: true, issuer: 'https://oidc-proxy-test.invalid', clientId: 'kinship', clientSecret: 'hale-secret',
                  providerName: 'Hale', scopes: ['openid'], groupsClaim: 'groups',
                  groups: { superadmin: [], familyadmin: [], member: [], user: [] }, mapping: false },
        publicUrl: 'https://tree.hale.example',
        log: () => undefined,
      });
      const r = await oidc.start({ ip: '192.0.2.1', returnTo: '/', inviteTokenHash: null }).then(() => 'reached', (e) => e.failure);
      console.log(JSON.stringify({ used, r }));`;
    const run = (env: Record<string, string>) =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env['PATH'] ?? '', ...env },
        encoding: 'utf8',
        timeout: 30_000,
      });
    try {
      const through = await run({ HTTPS_PROXY: `http://127.0.0.1:${port}` });
      expect(JSON.parse(through.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({
        used: true,
        r: 'sso_unavailable',
      });
      expect(connects).toEqual(['CONNECT oidc-proxy-test.invalid:443 HTTP/1.1']);
      connects.length = 0;
      await run({ HTTPS_PROXY: `http://127.0.0.1:${port}`, NO_PROXY: 'oidc-proxy-test.invalid' });
      expect(connects).toEqual([]);
      const direct = await run({});
      expect(JSON.parse(direct.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({
        used: false,
        r: 'sso_unavailable',
      });
      expect(connects).toEqual([]);
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  }, 60_000);
});

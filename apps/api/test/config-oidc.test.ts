// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The single sign-on settings (step 56, ADR 0044). OIDC_ENABLED is the master switch: on only for `true`, and while it is
// anything else the other OIDC_ settings are not read at all (they can stay in .env for the break glass). On, a missing
// issuer, client ID or secret stops the api with a message that names OIDC_ENABLED=false. HTTPS issuers only. The client secret
// is scrubbed from the environment and cleaned out of any error text.
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, scrubSecretsFromEnv, secretTexts } from '../src/config.js';
import { redactUrl, REDACTED, SECRET_QUERY_PARAMS } from '../src/log-redact.js';

const base = { DB_OWNER_PASSWORD: 'owner-secret', DB_APP_PASSWORD: 'app-secret' };
const noFiles = (path: string): string => {
  throw new Error(`no such file ${path}`);
};
const sso = {
  OIDC_ENABLED: 'true',
  OIDC_ISSUER_URL: 'https://auth.hale.example/application/o/kinship/',
  OIDC_CLIENT_ID: 'kinship',
  OIDC_CLIENT_SECRET: 'hale-client-secret-value',
};
const load = (env: Record<string, string>, warn: (m: string) => void = () => undefined) =>
  loadConfig({ ...base, ...env }, noFiles, warn);

describe('OIDC_ENABLED', () => {
  it('is off when unset, empty, false, or anything but "true", even with every other setting present', () => {
    for (const value of [undefined, '', 'false', 'FALSE', 'yes', '1', 'on']) {
      const warnings: string[] = [];
      const env = { ...sso, ...(value === undefined ? {} : { OIDC_ENABLED: value }) };
      if (value === undefined) delete (env as Record<string, string | undefined>)['OIDC_ENABLED'];
      const oidc = load(env, (m) => warnings.push(m)).oidc;
      expect(oidc.enabled, String(value)).toBe(false);
      // A value that is neither empty, true nor false is probably a typo: say so.
      expect(warnings.length, String(value)).toBe(['yes', '1', 'on'].includes(value ?? '') ? 1 : 0);
    }
    // Off: the other settings are not checked, so a broken one does not stop the api. What is there is kept, leniently, for
    // Admin → Sign-in & SSO (step 56c): never the secret, only whether one is set, and no _FILE is read.
    expect(load({ OIDC_ENABLED: 'false', OIDC_ISSUER_URL: 'http://plain.example' }).oidc).toEqual({
      enabled: false,
      present: {
        issuer: 'http://plain.example',
        clientIdSet: false,
        clientSecretSet: false,
        providerName: null,
        groupsClaim: 'groups',
        groups: { superadmin: [], familyadmin: [], member: [], user: [] },
      },
    });
    const off = load({ ...sso, OIDC_ENABLED: 'false', OIDC_GROUP_MEMBER: 'kinship-members, hale-cousins' }).oidc;
    expect(off).toMatchObject({
      enabled: false,
      present: { clientIdSet: true, clientSecretSet: true, groups: { member: ['kinship-members', 'hale-cousins'] } },
    });
    expect(JSON.stringify(off)).not.toContain(sso.OIDC_CLIENT_SECRET);
  });

  it('is on for "true" in any case, with the defaults of the SSO doc', () => {
    for (const value of ['true', 'TRUE', ' True ']) {
      expect(load({ ...sso, OIDC_ENABLED: value }).oidc).toEqual({
        enabled: true,
        issuer: 'https://auth.hale.example/application/o/kinship/',
        clientId: 'kinship',
        clientSecret: 'hale-client-secret-value',
        providerName: 'Single sign-on',
        scopes: ['openid', 'profile', 'email', 'groups'],
        groupsClaim: 'groups',
        groups: { superadmin: [], familyadmin: [], member: [], user: [] },
        mapping: false,
      });
    }
  });

  it('reads the provider name, scopes, claim and group lists (comma separated, trimmed, exact)', () => {
    const config = load({
      ...sso,
      OIDC_PROVIDER_NAME: 'Hale Sign-in',
      OIDC_SCOPES: 'openid email  profile',
      OIDC_GROUPS_CLAIM: 'roles',
      OIDC_GROUP_SUPERADMIN: 'kinship-superadmins',
      OIDC_GROUP_MEMBER: ' kinship-members , Kinship Members ,',
    }).oidc;
    expect(config).toMatchObject({
      providerName: 'Hale Sign-in',
      scopes: ['openid', 'email', 'profile'],
      groupsClaim: 'roles',
      groups: {
        superadmin: ['kinship-superadmins'],
        familyadmin: [],
        member: ['kinship-members', 'Kinship Members'],
        user: [],
      },
      mapping: true,
    });
  });

  it('reads the secret from OIDC_CLIENT_SECRET_FILE', () => {
    const config = loadConfig(
      { ...base, ...sso, OIDC_CLIENT_SECRET: '', OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc' },
      (path) => (path === '/run/secrets/oidc' ? 'from-the-file\n' : noFiles(path)),
    );
    expect(config.oidc).toMatchObject({ clientSecret: 'from-the-file' });
  });

  it('stops the api when on and the issuer, client ID or secret is missing, naming the way out', () => {
    for (const missing of ['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) {
      const env = { ...sso, [missing]: '' };
      expect(() => load(env), missing).toThrow(ConfigError);
      expect(() => load(env), missing).toThrow(new RegExp(`${missing}.*OIDC_ENABLED=false`));
    }
  });

  it('takes an https:// issuer only, with no user, query or fragment', () => {
    for (const issuer of [
      'http://auth.hale.example',
      'auth.hale.example',
      'https://user:pw@auth.hale.example',
      'https://auth.hale.example/?x=1',
      'https://auth.hale.example/#x',
    ]) {
      expect(() => load({ ...sso, OIDC_ISSUER_URL: issuer }), issuer).toThrow(/OIDC_ISSUER_URL/);
    }
  });

  it('refuses scopes without openid, and a provider name that is not one short line', () => {
    expect(() => load({ ...sso, OIDC_SCOPES: 'email profile' })).toThrow(/openid/);
    expect(() => load({ ...sso, OIDC_PROVIDER_NAME: 'x'.repeat(61) })).toThrow(/OIDC_PROVIDER_NAME/);
    expect(() => load({ ...sso, OIDC_PROVIDER_NAME: '<b>Hale</b>' })).toThrow(/OIDC_PROVIDER_NAME/);
    expect(() => load({ ...sso, OIDC_CLIENT_SECRET: 'change-me-oidc' })).toThrow(/placeholder/);
  });
});

describe('the client secret', () => {
  it('is scrubbed from the environment, with its _FILE', () => {
    const env: Record<string, string | undefined> = {
      OIDC_CLIENT_SECRET: 'x',
      OIDC_CLIENT_SECRET_FILE: '/f',
      OIDC_CLIENT_ID: 'id',
    };
    scrubSecretsFromEnv(env);
    expect(env).toEqual({ OIDC_CLIENT_ID: 'id' });
  });

  it('is among the secret texts, as written, in base64 and as the Basic authorization value', () => {
    const texts = secretTexts(load(sso));
    expect(texts).toContain('hale-client-secret-value');
    expect(texts).toContain(Buffer.from('hale-client-secret-value').toString('base64'));
    expect(texts).toContain(Buffer.from('kinship:hale-client-secret-value').toString('base64'));
    expect(secretTexts(load({}))).not.toContain('hale-client-secret-value');
  });
});

describe('the request log', () => {
  it('redacts every OpenID Connect parameter that could carry a secret', () => {
    const url =
      '/api/auth/oidc/callback?code=c0de&state=st4te&iss=https%3A%2F%2Foidc.test&session_state=ss&id_token=eyJx&access_token=at&nonce=n&code_verifier=v&client_secret=cs&refresh_token=rt&invite=inv';
    expect(redactUrl(url)).toBe(
      `/api/auth/oidc/callback?code=${REDACTED}&state=${REDACTED}&iss=https%3A%2F%2Foidc.test&session_state=${REDACTED}&id_token=${REDACTED}&access_token=${REDACTED}&nonce=${REDACTED}&code_verifier=${REDACTED}&client_secret=${REDACTED}&refresh_token=${REDACTED}&invite=${REDACTED}`,
    );
    expect(SECRET_QUERY_PARAMS).toContain('state');
  });
});

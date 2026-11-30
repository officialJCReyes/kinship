// SPDX-License-Identifier: AGPL-3.0-or-later
import { isSsoError, SOURCE_URL } from '@kinship/shared';
import type { MessageKey } from '@kinship/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { ApiError, fetchVersion } from '../api.js';
import { pendingKey, useCodeSignIn, useLogin, usePendingStage } from '../auth.js';
import { useNotices } from '../notices.js';
import { CardHeader } from '../components/LogoMark.js';
import { Field } from '../components/Field.js';
import { t } from '../i18n.js';
import { useResetByEmail, useSso } from '../lib/auth-options.js';
import { SsoButton } from '../components/SsoButton.js';
import { Loading } from '../components/States.js';

function loginErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_credentials') return t('login.invalidCredentials');
    if (error.code === 'rate_limited') {
      return t('login.rateLimited', { minutes: Math.max(1, Math.ceil((error.retryAfterSeconds ?? 60) / 60)) });
    }
    if (error.status === undefined || error.status >= 500) return t('common.cannotReachApi');
  } else {
    return t('common.cannotReachApi');
  }
  return t('common.unexpectedError');
}

function codeErrorMessage(error: unknown, recovery: boolean): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_code') return recovery ? t('totp.invalidRecovery') : t('totp.invalidCode');
    if (error.code === 'rate_limited') {
      return t('totp.rateLimited', { minutes: Math.max(1, Math.ceil((error.retryAfterSeconds ?? 60) / 60)) });
    }
    if (error.status === undefined || error.status >= 500) return t('common.cannotReachApi');
  } else {
    return t('common.cannotReachApi');
  }
  return t('common.unexpectedError');
}

/**
 * The code step after a SuperAdmin's password (step 55, ADR 0043): a 6-digit code from the authenticator app, or one of the
 * recovery codes. A session that waited too long (10 minutes) goes back to the password.
 */
function CodeStep({ onExpired }: { onExpired: () => void }) {
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const signIn = useCodeSignIn();
  const { notify } = useNotices();

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    signIn.mutate(code.trim(), {
      onSuccess: (me) => {
        if (me.recoveryCodesLeft !== undefined)
          notify('warning', t('totp.recoveryUsed', { count: me.recoveryCodesLeft }));
      },
      onError: (error) => {
        if (error instanceof ApiError && error.status === 401) onExpired();
      },
    });
  };
  const toggle = () => {
    setRecovery(!recovery);
    setCode('');
    signIn.reset();
  };

  return (
    <section className="card narrow">
      <CardHeader>
        <h1>{t('totp.title')}</h1>
      </CardHeader>
      <p>{recovery ? t('totp.recoveryIntro') : t('totp.codeIntro')}</p>
      <form onSubmit={onSubmit} noValidate>
        {recovery ? (
          <Field
            key="recovery"
            label={t('totp.recoveryCode')}
            name="recovery-code"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            required
          />
        ) : (
          <Field
            key="code"
            label={t('totp.code')}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            required
          />
        )}
        {signIn.isError ? (
          <div className="alert" role="alert">
            {codeErrorMessage(signIn.error, recovery)}
          </div>
        ) : null}
        <button className="button primary card-submit" type="submit" disabled={signIn.isPending}>
          {signIn.isPending ? t('totp.submitting') : t('totp.submit')}
        </button>
      </form>
      <p className="small">
        <button type="button" className="link-button" onClick={toggle}>
          {recovery ? t('totp.useApp') : t('totp.useRecovery')}
        </button>
      </p>
    </section>
  );
}

export function LoginPage() {
  const pending = usePendingStage();
  const client = useQueryClient();
  const [expired, setExpired] = useState(false);
  if (pending === 'totp') {
    return (
      <CodeStep
        onExpired={() => {
          setExpired(true);
          client.setQueryData(pendingKey, null);
        }}
      />
    );
  }
  return <SignInStep expired={expired} />;
}

/** Single sign-on decides the page: the provider's button while it is on, the password form otherwise (step 56). */
function SignInStep({ expired }: { expired: boolean }) {
  const sso = useSso();
  if (!sso.known) {
    return (
      <section className="card narrow">
        <CardHeader />
        <Loading />
      </section>
    );
  }
  if (sso.providerName !== null) return <SsoStep providerName={sso.providerName} />;
  return <PasswordStep expired={expired} />;
}

/**
 * Sign-in while single sign-on is on (step 56, ADR 0044): only "Sign in with <provider>", and a line saying a KinShip password
 * cannot be used. A sign-in that came back without working lands here with ?sso_error=<code>, said in words.
 */
function SsoStep({ providerName }: { providerName: string }) {
  const [params] = useSearchParams();
  const location = useLocation();
  const failed = params.get('sso_error');
  const from = (location.state as { from?: unknown } | null)?.from;
  const version = useQuery({ queryKey: ['api', 'version'], queryFn: ({ signal }) => fetchVersion(signal) });
  return (
    <section className="card narrow">
      <CardHeader>
        <h1>{t('login.title')}</h1>
      </CardHeader>
      {isSsoError(failed) ? (
        <div className="alert" role="alert">
          {t(`sso.error.${failed}` as MessageKey, { provider: providerName })}
        </div>
      ) : null}
      <SsoButton providerName={providerName} {...(typeof from === 'string' ? { returnTo: from } : {})} />
      <p className="muted small" role="status">
        {t('sso.localOff')}
      </p>
      <p className="muted small login-footer">
        {t('login.footer', { version: version.data?.version ?? __WEB_VERSION__ })} ·{' '}
        <a href={SOURCE_URL} target="_blank" rel="noopener">
          {t('about.sourceCode')}
        </a>
      </p>
    </section>
  );
}

function PasswordStep({ expired }: { expired: boolean }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const login = useLogin();
  // "Forgot password?" links to /forgot only when the server says a reset email can be sent (email set up, no SSO only).
  const { resetByEmail } = useResetByEmail();
  const version = useQuery({ queryKey: ['api', 'version'], queryFn: ({ signal }) => fetchVersion(signal) });

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    login.mutate({ email, password });
  };

  return (
    <section className="card narrow">
      <CardHeader>
        <h1>{t('login.title')}</h1>
      </CardHeader>
      {expired && !login.isError ? (
        <div className="alert" role="alert">
          {t('totp.expired')}
        </div>
      ) : null}
      <form onSubmit={onSubmit} noValidate>
        <Field
          label={t('login.email')}
          type="email"
          name="email"
          autoComplete="username"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
        <Field
          label={t('login.password')}
          type="password"
          name="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        {login.isError ? (
          <div className="alert" role="alert">
            {loginErrorMessage(login.error)}
          </div>
        ) : null}
        <button className="button primary card-submit" type="submit" disabled={login.isPending}>
          {login.isPending ? t('login.submitting') : t('login.submit')}
        </button>
      </form>
      {resetByEmail ? (
        <p className="small forgot-link">
          <Link to="/forgot">{t('login.forgotLink')}</Link>
        </p>
      ) : (
        <p className="muted small">{t('login.forgot')}</p>
      )}
      <p className="muted small login-footer">
        {t('login.footer', { version: version.data?.version ?? __WEB_VERSION__ })} ·{' '}
        <a href={SOURCE_URL} target="_blank" rel="noopener">
          {t('about.sourceCode')}
        </a>
      </p>
    </section>
  );
}

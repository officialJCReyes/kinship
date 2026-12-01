// SPDX-License-Identifier: AGPL-3.0-or-later
//
// My settings → Two-step sign-in (step 55c, ADR 0043), for a SuperAdmin only (two-step sign-in is for SuperAdmins in 0.4, and
// always on for them). It shows since when this authenticator is set up and how many recovery codes are left, and offers two
// things, each behind proof (a current code from the app, or an unused recovery code):
//   - Make new recovery codes: all ten are replaced and shown once (Copy, Download), the old ones stop working.
//   - Set up a new authenticator: the password and a code, then the new app's key and its first code. The old authenticator
//     keeps working until that code is confirmed, so giving up half-way changes nothing.
// There is no "turn off": `kinship reset-totp` on the server is the only way (ADR 0043).
import { RECOVERY_CODE_COUNT, RECOVERY_CODES_LOW } from '@kinship/shared';
import type { MeResponse, MessageKey, TotpEnrolStart } from '@kinship/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import * as api from '../api.js';
import { ApiError } from '../api.js';
import { meKey } from '../auth.js';
import { Field } from '../components/Field.js';
import { AuthenticatorKey, RecoveryCodeList } from '../components/TwoStepParts.js';
import { t } from '../i18n.js';
import { errorMessage } from '../lib/errors.js';
import { formatMoment } from '../lib/timestamps.js';

export const totpStatusKey = ['auth', 'totp-status'] as const;

type Mode =
  | { kind: 'idle' }
  | { kind: 'regenerate' }
  | { kind: 'replace' }
  | { kind: 'scan'; start: TotpEnrolStart }
  | { kind: 'codes'; codes: string[]; after: 'regenerated' | 'replaced' };

/** What went wrong, in words; `proof` says whether the code was the current one or a recovery code (either works). */
function failureText(error: unknown, proof: 'either' | 'new-app'): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_code') {
      return proof === 'either' ? t('settings.twoStep.invalidProof') : t('totp.invalidCode');
    }
    if (error.code === 'rate_limited') {
      return t('totp.rateLimited', { minutes: Math.max(1, Math.ceil((error.retryAfterSeconds ?? 60) / 60)) });
    }
    if (error.code === 'enrolment_not_started') return t('settings.twoStep.expired');
  }
  return errorMessage(error);
}

/** The heading of a panel that just opened: focus moves to it, so a screen reader hears where it is. */
function PanelHeading({ children }: { children: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <h3 ref={heading} tabIndex={-1} className="two-step-panel-title">
      {children}
    </h3>
  );
}

function ProofForm({
  title,
  intro,
  submit,
  withPassword,
  onCancel,
  onDone,
  run,
}: {
  title: string;
  intro: string;
  submit: string;
  withPassword: boolean;
  onCancel: () => void;
  onDone: (value: unknown) => void;
  run: (input: { password: string; code: string }) => Promise<unknown>;
}) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const wrongPassword = failure instanceof ApiError && failure.code === 'invalid_current_password';

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFailure(null);
    setBusy(true);
    try {
      onDone(await run({ password, code: code.trim() }));
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="two-step-panel" onSubmit={(event) => void onSubmit(event)} noValidate>
      <PanelHeading>{title}</PanelHeading>
      <p className="small">{intro}</p>
      {withPassword ? (
        <Field
          label={t('settings.twoStep.password')}
          type="password"
          name="two-step-password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          error={wrongPassword ? t('error.invalid_current_password') : undefined}
          required
        />
      ) : null}
      <Field
        label={t('settings.twoStep.proof')}
        name="two-step-proof"
        autoComplete="one-time-code"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={64}
        value={code}
        onChange={(event) => setCode(event.target.value)}
        required
      />
      <div className="alert-slot" role="alert">
        {failure && !wrongPassword ? <div className="alert">{failureText(failure, 'either')}</div> : null}
      </div>
      <div className="actions wrap">
        <button className="button primary" type="submit" disabled={busy}>
          {busy ? t('settings.twoStep.working') : submit}
        </button>
        <button className="button" type="button" onClick={onCancel} disabled={busy}>
          {t('settings.twoStep.cancel')}
        </button>
      </div>
    </form>
  );
}

function ScanPanel({
  start,
  onCancel,
  onDone,
}: {
  start: TotpEnrolStart;
  onCancel: () => void;
  onDone: (codes: string[]) => void;
}) {
  const client = useQueryClient();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFailure(null);
    setBusy(true);
    try {
      const done = await api.confirmReplacement(code.trim());
      client.setQueryData(meKey, done.me);
      onDone(done.recoveryCodes);
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="two-step-panel" onSubmit={(event) => void onSubmit(event)} noValidate>
      <PanelHeading>{t('settings.twoStep.replace')}</PanelHeading>
      <p className="small">{t('settings.twoStep.stillWorks')}</p>
      <h4 className="enrol-step">{t('settings.twoStep.scan')}</h4>
      <AuthenticatorKey start={start} />
      <h4 className="enrol-step">{t('settings.twoStep.enterNew')}</h4>
      <Field
        label={t('settings.twoStep.newCode')}
        name="two-step-new-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={6}
        value={code}
        onChange={(event) => setCode(event.target.value)}
        required
      />
      <div className="alert-slot" role="alert">
        {failure ? <div className="alert">{failureText(failure, 'new-app')}</div> : null}
      </div>
      <div className="actions wrap">
        <button className="button primary" type="submit" disabled={busy}>
          {busy ? t('settings.twoStep.working') : t('settings.twoStep.switch')}
        </button>
        <button className="button" type="button" onClick={onCancel} disabled={busy}>
          {t('settings.twoStep.keepCurrent')}
        </button>
      </div>
    </form>
  );
}

/**
 * First-time setup from a session signed in through the provider (step 56c, the 56b routes): for a SuperAdmin with no
 * authenticator, or an account whose groups say SuperAdmin. A local password comes first. Confirming the first code shows the
 * ten recovery codes once and, when the groups say so, makes the account a SuperAdmin at once. Never asked at an SSO sign-in:
 * it is for the local sign-in after OIDC_ENABLED=false.
 */
function SsoSetupCard({ me }: { me: MeResponse }) {
  const client = useQueryClient();
  const hasPassword = me.ssoAccount?.hasLocalPassword === true;
  const [mode, setMode] = useState<
    { kind: 'idle' } | { kind: 'scan'; start: TotpEnrolStart } | { kind: 'codes'; codes: string[] }
  >({ kind: 'idle' });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const begin = async () => {
    setFailure(null);
    setBusy(true);
    try {
      setMode({ kind: 'scan', start: await api.startSsoTotpSetup() });
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  const confirm = async (event: FormEvent) => {
    event.preventDefault();
    setFailure(null);
    setBusy(true);
    try {
      const done = await api.confirmSsoTotpSetup(code.trim());
      setCode('');
      setMode({ kind: 'codes', codes: done.recoveryCodes });
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  // `me` is read again once the codes are put away: the role (a SuperAdmin now, when the groups say so) and the card change.
  const finish = () => void client.invalidateQueries({ queryKey: meKey });

  return (
    <section className="card settings-card two-step" aria-labelledby="two-step-title">
      <h2 id="two-step-title">{t('settings.twoStep.title')}</h2>
      <p className="muted">{t('settings.twoStep.ssoHelp')}</p>
      {!hasPassword ? <p className="callout">{t('settings.twoStep.passwordFirst')}</p> : null}
      {hasPassword && mode.kind === 'idle' ? (
        <div className="actions wrap">
          <button className="button primary" type="button" disabled={busy} onClick={() => void begin()}>
            {busy ? t('settings.twoStep.working') : t('settings.twoStep.setUp')}
          </button>
        </div>
      ) : null}
      {mode.kind === 'scan' ? (
        <form className="two-step-panel" onSubmit={(event) => void confirm(event)} noValidate>
          <PanelHeading>{t('settings.twoStep.setUp')}</PanelHeading>
          <h4 className="enrol-step">{t('settings.twoStep.scan')}</h4>
          <AuthenticatorKey start={mode.start} />
          <h4 className="enrol-step">{t('settings.twoStep.enterNew')}</h4>
          <Field
            label={t('settings.twoStep.newCode')}
            name="two-step-setup-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            required
          />
          <div className="actions wrap">
            <button className="button primary" type="submit" disabled={busy}>
              {busy ? t('settings.twoStep.working') : t('settings.twoStep.turnOn')}
            </button>
            <button className="button" type="button" disabled={busy} onClick={() => setMode({ kind: 'idle' })}>
              {t('settings.twoStep.cancel')}
            </button>
          </div>
        </form>
      ) : null}
      <div className="alert-slot" role="alert">
        {failure ? <div className="alert">{failureText(failure, 'new-app')}</div> : null}
      </div>
      <div className="two-step-status" role="status">
        {mode.kind === 'codes' ? t('settings.twoStep.result.setUp') : ''}
      </div>
      {mode.kind === 'codes' ? (
        <div className="two-step-panel">
          <PanelHeading>{t('settings.twoStep.newCodesTitle')}</PanelHeading>
          <p className="small">{t('settings.twoStep.newCodesIntro')}</p>
          <RecoveryCodeList codes={mode.codes} email={me.user.email} />
          <div className="actions wrap">
            <button className="button primary" type="button" onClick={finish}>
              {t('settings.twoStep.done')}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function TwoStepCard({ me }: { me: MeResponse }) {
  const user = me.user;
  const isSuperAdmin = user.role === 'superadmin';
  // A session signed in through the provider, with no authenticator yet: first-time setup (step 56c).
  const ssoSetup =
    me.ssoAccount !== undefined &&
    !me.ssoAccount.hasAuthenticator &&
    (isSuperAdmin || me.superAdminByGroup !== undefined);
  const client = useQueryClient();
  const status = useQuery({
    queryKey: totpStatusKey,
    queryFn: ({ signal }) => api.fetchTotpStatus(signal),
    enabled: isSuperAdmin && !ssoSetup,
    retry: false,
  });
  const [mode, setMode] = useState<Mode>({ kind: 'idle' });
  const [result, setResult] = useState<'' | 'regenerated' | 'replaced' | 'cancelled'>('');

  if (ssoSetup) return <SsoSetupCard me={me} />;
  // Two-step sign-in is for SuperAdmins in 0.4: nobody else sees this card.
  if (!isSuperAdmin) return null;

  const refresh = () => void client.invalidateQueries({ queryKey: totpStatusKey });
  const open = (next: Mode) => {
    setResult('');
    setMode(next);
  };
  const cancel = (changedNothing: boolean) => {
    setMode({ kind: 'idle' });
    setResult(changedNothing ? 'cancelled' : '');
    refresh();
  };
  const left = status.data?.recoveryCodesLeft;

  return (
    <section className="card settings-card two-step" aria-labelledby="two-step-title">
      <h2 id="two-step-title">{t('settings.twoStep.title')}</h2>
      <p className="muted">{t('settings.twoStep.help')}</p>
      {status.isError ? (
        <div className="alert" role="alert">
          {t('settings.twoStep.statusFailed')} {errorMessage(status.error)}
        </div>
      ) : (
        <dl className="facts">
          <dt>{t('settings.twoStep.state')}</dt>
          <dd>{status.data ? t('settings.twoStep.onSince', { date: formatMoment(status.data.since) }) : '…'}</dd>
          <dt>{t('settings.twoStep.codesLeft')}</dt>
          <dd>
            {left === undefined ? '…' : t('settings.twoStep.codesCount', { count: left, total: RECOVERY_CODE_COUNT })}
          </dd>
        </dl>
      )}
      {left !== undefined && left <= RECOVERY_CODES_LOW ? (
        <p className="callout warn">
          {left === 0 ? t('settings.twoStep.codesNone') : t('settings.twoStep.codesLow', { count: left })}
        </p>
      ) : null}
      {status.data?.replacementPending && mode.kind === 'idle' ? (
        <p className="small muted">{t('settings.twoStep.pendingNote')}</p>
      ) : null}

      <div className="two-step-status" role="status">
        {result ? t(`settings.twoStep.result.${result}` as MessageKey) : ''}
      </div>

      {mode.kind === 'idle' && !status.isError ? (
        <div className="actions wrap">
          <button className="button" type="button" disabled={!status.data} onClick={() => open({ kind: 'regenerate' })}>
            {t('settings.twoStep.regenerate')}
          </button>
          <button className="button" type="button" disabled={!status.data} onClick={() => open({ kind: 'replace' })}>
            {t('settings.twoStep.replace')}
          </button>
        </div>
      ) : null}

      {mode.kind === 'regenerate' ? (
        <ProofForm
          title={t('settings.twoStep.regenerate')}
          intro={t('settings.twoStep.regenerateIntro')}
          submit={t('settings.twoStep.regenerateSubmit')}
          withPassword={false}
          onCancel={() => cancel(true)}
          run={({ code }) => api.regenerateRecoveryCodes(code)}
          onDone={(value) => {
            setMode({
              kind: 'codes',
              codes: (value as { recoveryCodes: string[] }).recoveryCodes,
              after: 'regenerated',
            });
            setResult('regenerated');
            refresh();
          }}
        />
      ) : null}

      {mode.kind === 'replace' ? (
        <ProofForm
          title={t('settings.twoStep.replace')}
          intro={t('settings.twoStep.replaceIntro')}
          submit={t('settings.twoStep.continue')}
          withPassword
          onCancel={() => cancel(true)}
          run={({ password, code }) => api.startReplacement({ password, code })}
          onDone={(value) => setMode({ kind: 'scan', start: value as TotpEnrolStart })}
        />
      ) : null}

      {mode.kind === 'scan' ? (
        <ScanPanel
          start={mode.start}
          onCancel={() => cancel(true)}
          onDone={(codes) => {
            setMode({ kind: 'codes', codes, after: 'replaced' });
            setResult('replaced');
            refresh();
          }}
        />
      ) : null}

      {mode.kind === 'codes' ? (
        <div className="two-step-panel">
          <PanelHeading>{t('settings.twoStep.newCodesTitle')}</PanelHeading>
          <p className="small">{t('settings.twoStep.newCodesIntro')}</p>
          <RecoveryCodeList codes={mode.codes} email={user.email} />
          <div className="actions wrap">
            <button className="button primary" type="button" onClick={() => setMode({ kind: 'idle' })}>
              {t('settings.twoStep.done')}
            </button>
          </div>
        </div>
      ) : null}

      <p className="small muted">{t('settings.twoStep.resetHint')}</p>
    </section>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
//
// /enrol: setting up two-step sign-in (step 55, ADR 0043). Every SuperAdmin without an authenticator lands here after the
// password (or at the end of the first-run wizard, or after a set-password link): scan the QR code (or type the key), enter
// the first code, then save the ten recovery codes, which are shown only now. Signing in completes when they press Continue.
import type { MeResponse, TotpEnrolStart } from '@kinship/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import * as api from '../api.js';
import { ApiError } from '../api.js';
import { finishSignIn, usePendingStage, useSession } from '../auth.js';
import { Field } from '../components/Field.js';
import { CardHeader } from '../components/LogoMark.js';
import { AuthenticatorKey, RecoveryCodeList } from '../components/TwoStepParts.js';
import { Loading } from '../components/States.js';
import { t } from '../i18n.js';
import { errorMessage } from '../lib/errors.js';
import { entryAddress } from '../tree/treeView.js';

export { recoveryFileText } from '../components/TwoStepParts.js';

/** The recovery codes, once: copy, download, and Continue when they are saved. */
function RecoveryCodes({
  done,
  onContinue,
}: {
  done: { recoveryCodes: string[]; me: MeResponse };
  onContinue: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className="card narrow enrol">
      <CardHeader>
        <h1 ref={heading} tabIndex={-1}>
          {t('enrol.codesTitle')}
        </h1>
      </CardHeader>
      <p>{t('enrol.codesIntro')}</p>
      <RecoveryCodeList codes={done.recoveryCodes} email={done.me.user.email} />
      <label className="check-row">
        <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} />{' '}
        {t('enrol.saved')}
      </label>
      <button className="button primary card-submit" type="button" disabled={!saved} onClick={onContinue}>
        {t('enrol.continue')}
      </button>
    </section>
  );
}

/** Scan, type the first code. */
function Setup({
  start,
  onDone,
}: {
  start: TotpEnrolStart;
  onDone: (done: { recoveryCodes: string[]; me: MeResponse }) => void;
}) {
  const [code, setCode] = useState('');
  const confirm = useMutation({ mutationFn: api.confirmEnrolment, onSuccess: onDone });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    confirm.mutate(code.trim());
  };
  const failure = confirm.error;
  return (
    <section className="card narrow enrol">
      <CardHeader>
        <h1>{t('enrol.title')}</h1>
      </CardHeader>
      <p>{t('enrol.intro')}</p>
      <h2 className="enrol-step">{t('enrol.step1')}</h2>
      <AuthenticatorKey start={start} />
      <h2 className="enrol-step">{t('enrol.step2')}</h2>
      <form onSubmit={onSubmit} noValidate>
        <Field
          label={t('enrol.code')}
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          maxLength={6}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          required
        />
        {failure ? (
          <div className="alert" role="alert">
            {failure instanceof ApiError && failure.code === 'invalid_code'
              ? t('totp.invalidCode')
              : failure instanceof ApiError && failure.code === 'enrolment_not_started'
                ? t('enrol.notStarted')
                : errorMessage(failure)}
          </div>
        ) : null}
        <button className="button primary card-submit" type="submit" disabled={confirm.isPending}>
          {confirm.isPending ? t('enrol.submitting') : t('enrol.submit')}
        </button>
      </form>
    </section>
  );
}

export function EnrolPage() {
  const session = useSession(true);
  const pending = usePendingStage();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [done, setDone] = useState<{ recoveryCodes: string[]; me: MeResponse } | null>(null);
  const start = useMutation({ mutationFn: api.startEnrolment });
  const started = useRef(false);
  const shouldStart = pending === 'enrol' && !done;

  // One new key per visit to this page (each call replaces the one being set up).
  useEffect(() => {
    if (!shouldStart || started.current) return;
    started.current = true;
    start.mutate();
  }, [shouldStart, start]);

  // The recovery codes stay on screen until Continue, whatever else changes.
  if (done) {
    return (
      <RecoveryCodes
        done={done}
        onContinue={() => {
          finishSignIn(client, done.me);
          const personId = done.me.user.personId;
          void navigate(personId ? entryAddress(personId, done.me.user.treeDefaultView) : '/', { replace: true });
        }}
      />
    );
  }
  if (session.isPending) return <Loading />;
  if (session.data) return <Navigate to="/" replace />;
  if (pending !== 'enrol') return <Navigate to="/login" replace />;
  if (start.isError) {
    return (
      <section className="card narrow">
        <div className="alert" role="alert">
          {t('enrol.startFailed')}
        </div>
      </section>
    );
  }
  if (!start.data) return <Loading />;
  return <Setup start={start.data} onDone={setDone} />;
}

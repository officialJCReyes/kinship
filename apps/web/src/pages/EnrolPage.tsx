// SPDX-License-Identifier: AGPL-3.0-or-later
//
// /enrol: setting up two-step sign-in (step 55, ADR 0043). Every SuperAdmin without an authenticator lands here after the
// password (or at the end of the first-run wizard, or after a set-password link): scan the QR code (or type the key), enter
// the first code, then save the ten recovery codes, which are shown only now. Signing in completes when they press Continue.
import { groupSecret } from '@kinship/shared';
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
import { QrCode } from '../components/QrCode.js';
import { Loading } from '../components/States.js';
import { t } from '../i18n.js';
import { errorMessage } from '../lib/errors.js';
import { entryAddress } from '../tree/treeView.js';

type CopyState = 'idle' | 'copied' | 'failed';

function useCopy(): [CopyState, (text: string) => Promise<void>] {
  const [state, setState] = useState<CopyState>('idle');
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  };
  return [state, copy];
}

/** The text of the downloaded file: what it is, for which account and site, and that each code works once. */
export function recoveryFileText(email: string, address: string, codes: readonly string[]): string {
  return [
    t('enrol.file.title'),
    t('enrol.file.account', { email }),
    t('enrol.file.site', { address }),
    t('enrol.file.once'),
    '',
    ...codes,
    '',
  ].join('\n');
}

function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function CopyStatus({ state }: { state: CopyState }) {
  return (
    <span className="small muted" role="status">
      {state === 'copied' ? t('enrol.copied') : state === 'failed' ? t('enrol.copyFailed') : ''}
    </span>
  );
}

/** The recovery codes, once: copy, download, and Continue when they are saved. */
function RecoveryCodes({
  done,
  onContinue,
}: {
  done: { recoveryCodes: string[]; me: MeResponse };
  onContinue: () => void;
}) {
  const [copied, copy] = useCopy();
  const [saved, setSaved] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const text = done.recoveryCodes.join('\n');
  return (
    <section className="card narrow enrol">
      <CardHeader>
        <h1 ref={heading} tabIndex={-1}>
          {t('enrol.codesTitle')}
        </h1>
      </CardHeader>
      <p>{t('enrol.codesIntro')}</p>
      <ol className="recovery-codes" aria-label={t('enrol.codesList')}>
        {done.recoveryCodes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ol>
      <div className="actions wrap">
        <button type="button" className="button" onClick={() => void copy(text)}>
          {t('enrol.copyCodes')}
        </button>
        <button
          type="button"
          className="button"
          onClick={() =>
            downloadText(
              t('enrol.file.name'),
              recoveryFileText(done.me.user.email, window.location.origin, done.recoveryCodes),
            )
          }
        >
          {t('enrol.download')}
        </button>
        <CopyStatus state={copied} />
      </div>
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
  const [copied, copy] = useCopy();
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
      <div className="qr-frame">
        <QrCode text={start.uri} label={t('enrol.qrLabel')} />
      </div>
      <p className="small">{t('enrol.cantScan')}</p>
      <p className="enrol-key">
        <code data-testid="totp-secret">{groupSecret(start.secret)}</code>
      </p>
      <div className="actions wrap">
        <button type="button" className="button" onClick={() => void copy(start.secret)}>
          {t('enrol.copyKey')}
        </button>
        <a className="button" href={start.uri}>
          {t('enrol.openApp')}
        </a>
        <CopyStatus state={copied} />
      </div>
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

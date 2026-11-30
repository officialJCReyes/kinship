// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pieces of two-step sign-in (step 55, ADR 0043) shared by the enrolment page (/enrol) and the card in My settings
// (step 55c): the new authenticator's key (QR code, the key in groups of four, Copy, "Open in authenticator app") and the
// recovery codes shown once (the list, Copy, Download .txt).
import { groupSecret } from '@kinship/shared';
import type { TotpEnrolStart } from '@kinship/shared';
import { useState } from 'react';
import { t } from '../i18n.js';
import { QrCode } from './QrCode.js';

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
    <span className="small muted copy-status" role="status">
      {state === 'copied' ? t('enrol.copied') : state === 'failed' ? t('enrol.copyFailed') : ''}
    </span>
  );
}

/** The ten recovery codes, shown once, with Copy and Download (.txt). */
export function RecoveryCodeList({ codes, email }: { codes: readonly string[]; email: string }) {
  const [copied, copy] = useCopy();
  return (
    <>
      <ol className="recovery-codes" aria-label={t('enrol.codesList')}>
        {codes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ol>
      <div className="actions wrap">
        <button type="button" className="button" onClick={() => void copy(codes.join('\n'))}>
          {t('enrol.copyCodes')}
        </button>
        <button
          type="button"
          className="button"
          onClick={() => downloadText(t('enrol.file.name'), recoveryFileText(email, window.location.origin, codes))}
        >
          {t('enrol.download')}
        </button>
        <CopyStatus state={copied} />
      </div>
    </>
  );
}

/** A new authenticator's key: the QR code, the key to type by hand, Copy, and the otpauth:// link. */
export function AuthenticatorKey({ start }: { start: TotpEnrolStart }) {
  const [copied, copy] = useCopy();
  return (
    <>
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
    </>
  );
}

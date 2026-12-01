// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from 'react';
import * as api from '../api.js';
import { ApiError } from '../api.js';
import { t } from '../i18n.js';
import { errorMessage } from '../lib/errors.js';
import { leaveFor } from '../lib/leave-for.js';

/**
 * "Sign in with <provider>" (step 56, ADR 0044). Asks the api for the provider's address (a POST: an invitation's token goes in
 * the body, never in a URL) and sends the browser there. The provider sends it back to the api, which signs in and opens
 * `returnTo` (or /login with the reason when it did not work).
 */
export function SsoButton({
  providerName,
  label,
  returnTo,
  invite,
}: {
  providerName: string;
  label?: string;
  returnTo?: string;
  invite?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const onClick = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const { url } = await api.startSso({
        ...(returnTo ? { returnTo } : {}),
        ...(invite ? { invite } : {}),
      });
      leaveFor(url);
    } catch (error) {
      setBusy(false);
      setFailure(
        error instanceof ApiError && error.code === 'sso_unavailable'
          ? t('sso.error.sso_unavailable', { provider: providerName })
          : errorMessage(error),
      );
    }
  };

  return (
    <div className="sso-actions">
      {failure ? (
        <div className="alert" role="alert">
          {failure}
        </div>
      ) : null}
      <button className="button primary card-submit" type="button" disabled={busy} onClick={() => void onClick()}>
        {busy ? t('sso.starting', { provider: providerName }) : (label ?? t('sso.button', { provider: providerName }))}
      </button>
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import * as api from '../api.js';
import { ApiError } from '../api.js';
import { meKey } from '../auth.js';
import { CardHeader } from '../components/LogoMark.js';
import { t } from '../i18n.js';
import { useSso } from '../lib/auth-options.js';
import { errorMessage } from '../lib/errors.js';
import { forgetFragmentToken, takeFragmentToken } from '../lib/fragment-token.js';
import { InvalidLink } from './LinkPage.js';

/**
 * /secure ("Secure my account", from the "password changed" email). It reads the token from the fragment and clears it from
 * the address bar, then explains and asks. It sends NOTHING on load, not even a lookup: a mail scanner or link previewer that
 * runs the page's scripts must not be able to lock someone out by opening the link. Only a click on "Yes, secure my account"
 * posts (POST /api/links/secure). A link that does not work shows the same page as /invite and /reset.
 */
export function SecurePage() {
  const [token] = useState(() => takeFragmentToken());
  const sso = useSso();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [dead, setDead] = useState(token === '');
  const [done, setDone] = useState<{ emailed: boolean } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  if (dead) return <InvalidLink />;

  const onSecure = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const answer = await api.secureAccount(token);
      forgetFragmentToken();
      // Every session of the account is gone, this browser's included.
      client.setQueryData(meKey, null);
      setDone({ emailed: answer.emailed });
      window.setTimeout(() => heading.current?.focus(), 0);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'invalid_link') {
        forgetFragmentToken();
        setDead(true);
        return;
      }
      setFailure(error);
      setBusy(false);
    }
  };

  if (done) {
    return (
      <section className="card narrow">
        <CardHeader>
          <h1 ref={heading} tabIndex={-1}>
            {t('secure.doneTitle')}
          </h1>
        </CardHeader>
        <p role="status" className="secure-done">
          {t('secure.done')}
        </p>
        <p className="secure-next">
          {sso.providerName !== null
            ? t('sso.secureNext', { provider: sso.providerName })
            : done.emailed
              ? t('secure.emailed')
              : t('secure.notEmailed')}
        </p>
        <p className="muted">{t('secure.adminHelp')}</p>
        <p>
          <Link to="/login">{t('linkPage.toSignIn')}</Link>
        </p>
      </section>
    );
  }

  return (
    <section className="card narrow">
      <CardHeader>
        <h1>{t('secure.title')}</h1>
      </CardHeader>
      <p>{t('secure.intro')}</p>
      <p className="muted">{t('secure.notYou')}</p>
      {failure ? (
        <div className="alert" role="alert">
          {failure instanceof ApiError ? errorMessage(failure) : t('common.cannotReachApi')}
        </div>
      ) : null}
      <button className="button danger card-submit" type="button" disabled={busy} onClick={() => void onSecure()}>
        {busy ? t('secure.working') : t('secure.confirm')}
      </button>
      <p className="small">
        <Link to="/login">{t('secure.cancel')}</Link>
      </p>
    </section>
  );
}

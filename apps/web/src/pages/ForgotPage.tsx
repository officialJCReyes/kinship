// SPDX-License-Identifier: AGPL-3.0-or-later
import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router';
import * as api from '../api.js';
import { Field } from '../components/Field.js';
import { CardHeader } from '../components/LogoMark.js';
import { t } from '../i18n.js';
import { useSso } from '../lib/auth-options.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * /forgot ("Forgot password?"): one email field and one button, then one confirmation. The confirmation is the same whatever
 * the server does, and it does not wait for the server: it replaces the form the moment the form is sent, and the request runs
 * on its own (its answer, a 429, or no answer at all is never read). So neither the wording, nor how long the page takes, nor
 * where the focus goes says anything about the address. Only a malformed address is refused, before anything is sent, and that
 * depends on what was typed alone.
 */
export function ForgotPage() {
  const sso = useSso();
  const [email, setEmail] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [sent, setSent] = useState(false);
  const confirmation = useRef<HTMLHeadingElement>(null);
  const address = email.trim();
  const malformed = !EMAIL.test(address);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (malformed) return;
    void api.requestPasswordReset(address);
    setSent(true);
    window.setTimeout(() => confirmation.current?.focus(), 0);
  };

  // Single sign-on is on (step 56): KinShip has no password to reset; the provider handles it.
  if (sso.providerName !== null) {
    return (
      <section className="card narrow">
        <CardHeader>
          <h1>{t('forgot.title')}</h1>
        </CardHeader>
        <p role="status">{t('sso.forgot', { provider: sso.providerName })}</p>
        <p className="small">
          <Link to="/login">{t('forgot.back')}</Link>
        </p>
      </section>
    );
  }

  if (sent) {
    return (
      <section className="card narrow">
        <CardHeader>
          <h1 ref={confirmation} tabIndex={-1}>
            {t('forgot.sentTitle')}
          </h1>
        </CardHeader>
        <p role="status" className="forgot-sent">
          {t('forgot.sent')}
        </p>
        <p className="muted">{t('forgot.sentHelp')}</p>
        <p>
          <Link to="/login">{t('linkPage.toSignIn')}</Link>
        </p>
      </section>
    );
  }

  return (
    <section className="card narrow">
      <CardHeader>
        <h1>{t('forgot.title')}</h1>
      </CardHeader>
      <p>{t('forgot.intro')}</p>
      <form onSubmit={onSubmit} noValidate>
        <Field
          label={t('login.email')}
          type="email"
          name="email"
          autoComplete="username"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          error={submitted && malformed ? t('invite.emailInvalid') : undefined}
          required
        />
        <button className="button primary card-submit" type="submit">
          {t('forgot.submit')}
        </button>
      </form>
      <p className="small">
        <Link to="/login">{t('forgot.back')}</Link>
      </p>
    </section>
  );
}

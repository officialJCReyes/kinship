// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The persistent prompt (step 56c, answer 5 of the step 56 go): a SuperAdmin signed in through the provider whose break glass
// is not ready (no local password, or no authenticator app) sees one line at the top of every page, with the way to My
// settings. It never blocks anything: the SSO session is a full one. It goes once both are set up.
import { Link, useLocation } from 'react-router';
import { useSession } from '../auth.js';
import { t } from '../i18n.js';

export function BreakGlassPrompt() {
  const me = useSession(false).data;
  const { pathname } = useLocation();
  const account = me?.ssoAccount;
  if (!me || me.user.role !== 'superadmin' || !account) return null;
  if (account.hasLocalPassword && account.hasAuthenticator) return null;
  return (
    <p className="callout warn break-glass-prompt" role="status" data-status="break-glass">
      {t('sso.breakGlass.prompt')}{' '}
      {pathname === '/settings' ? null : <Link to="/settings">{t('sso.goToSettings')}</Link>}
    </p>
  );
}

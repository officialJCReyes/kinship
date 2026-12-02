// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A route that asks for the password again (a backup download, a restore) from an account signed in through the provider that
// has no KinShip password yet (step 56b answers 403 local_password_required). The dialog says so, with the way to My settings,
// instead of a password field nobody can fill in (step 56c).
import { Link } from 'react-router';
import { ApiError } from '../api.js';
import { useSession } from '../auth.js';
import { t } from '../i18n.js';

/** This account was signed in through the provider and has no local password, or the api just said so. */
export function useLocalPasswordMissing(error: unknown): boolean {
  const me = useSession(false).data;
  return (
    me?.ssoAccount?.hasLocalPassword === false ||
    (error instanceof ApiError && error.code === 'local_password_required')
  );
}

export function LocalPasswordRequired() {
  return (
    <p className="alert" role="alert" data-status="local-password-required">
      {t('error.local_password_required')} <Link to="/settings">{t('sso.goToSettings')}</Link>
    </p>
  );
}

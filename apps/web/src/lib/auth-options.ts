// SPDX-License-Identifier: AGPL-3.0-or-later
import { useQuery } from '@tanstack/react-query';
import * as api from '../api.js';

export const authOptionsKey = ['auth', 'options'] as const;

/**
 * GET /api/auth/options: whether "Forgot password?" sends a reset email, and whether single sign-on is on (step 56). Public, so
 * the sign-in page can read it, and the only mail flag a Family Admin can read too (Admin → Storage & email is the
 * SuperAdmin's), so the invite dialog uses it for "Send by email". An error counts as "no": the sign-in page then keeps the
 * password form (the api still refuses it while SSO is on), and the invite dialog shows the link as it always did.
 */
export function useAuthOptions() {
  return useQuery({
    queryKey: authOptionsKey,
    queryFn: ({ signal }) => api.fetchAuthOptions(signal),
    staleTime: 60_000,
    retry: false,
  });
}

export function useResetByEmail(): { known: boolean; resetByEmail: boolean } {
  const options = useAuthOptions();
  return { known: !options.isPending, resetByEmail: options.data?.resetByEmail === true };
}

/**
 * Single sign-on (step 56, ADR 0044): the provider's name while it is on, else null. While it is on every password form is
 * hidden (the api refuses them anyway), and the only way in is "Sign in with <provider>".
 */
export function useSso(): { known: boolean; providerName: string | null } {
  const options = useAuthOptions();
  // Known once the first answer (or failure) came: a later refetch of a failed query goes back to "pending" in TanStack Query,
  // and the page must not flip back to a spinner (and remount the form) each time.
  return { known: options.isFetched || !options.isPending, providerName: options.data?.sso?.providerName ?? null };
}

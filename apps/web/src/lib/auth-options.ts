// SPDX-License-Identifier: AGPL-3.0-or-later
import { useQuery } from '@tanstack/react-query';
import * as api from '../api.js';

export const authOptionsKey = ['auth', 'options'] as const;

/**
 * GET /api/auth/options: whether "Forgot password?" sends a reset email. Public, so the sign-in page can read it, and the only
 * mail flag a Family Admin can read too (Admin → Storage & email is the SuperAdmin's), so the invite dialog uses it for "Send
 * by email". Until single sign-on exists (step 56) it is exactly "email is set up". An error counts as "no": the sign-in page
 * then keeps the 0.3.0 wording, and the invite dialog shows the link as it always did.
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

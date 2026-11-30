// SPDX-License-Identifier: AGPL-3.0-or-later
import { isSetupSignInWithProvider, isSignInNext } from '@kinship/shared';
import type {
  MeResponse,
  SessionStage,
  SetupRequest,
  SetupResult,
  SetupSignInWithProvider,
  SignInResult,
} from '@kinship/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import * as api from './api.js';

export const setupStatusKey = ['setup', 'status'] as const;
export const meKey = ['auth', 'me'] as const;
/** A SuperAdmin half-signed-in after the password (step 55): the code step or enrolment is still to come. */
export const pendingKey = ['auth', 'pending'] as const;
export type PendingStage = Exclude<SessionStage, 'full'>;

/** Does this install still need its first-run setup? */
export function useSetupStatus() {
  return useQuery({ queryKey: setupStatusKey, queryFn: ({ signal }) => api.fetchSetupStatus(signal) });
}

/** The signed-in person (data is null when signed out or half-signed-in). Only asks once setup is done. */
export function useSession(enabled: boolean) {
  const client = useQueryClient();
  return useQuery({
    queryKey: meKey,
    queryFn: async ({ signal }) => {
      const session = await api.fetchSession(signal);
      client.setQueryData(pendingKey, session.pending);
      return session.me;
    },
    enabled,
    retry: false,
    // A change made in another browser or tab shows up as soon as this one is looked at again.
    refetchOnWindowFocus: 'always',
  });
}

/** Which two-step step this browser's session waits for, or null. Kept up to date by useSession and the sign-in answers. */
export function usePendingStage(): PendingStage | null {
  const query = useQuery<PendingStage | null>({
    queryKey: pendingKey,
    queryFn: () => null,
    enabled: false,
    initialData: null,
    staleTime: Infinity,
  });
  return query.data ?? null;
}

/** The wizard finished while single sign-on is on (step 56): no session, sign in with the provider. Kept for this page view. */
export const setupSsoKey = ['setup', 'sso'] as const;

export function useSetupSignInWithProvider(): SetupSignInWithProvider | null {
  const query = useQuery<SetupSignInWithProvider | null>({
    queryKey: setupSsoKey,
    queryFn: () => null,
    enabled: false,
    initialData: null,
    staleTime: Infinity,
  });
  return query.data ?? null;
}

/** Records the answer to the password, setup or a link: the signed-in account, or the step still to come. */
export function recordSignIn(client: QueryClient, result: SignInResult): void {
  if (isSignInNext(result)) {
    client.setQueryData(meKey, null);
    client.setQueryData(pendingKey, result.next);
    return;
  }
  client.setQueryData(pendingKey, null);
  client.setQueryData(meKey, result);
}

export function useLogin() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.login,
    onSuccess: (result: SignInResult) => recordSignIn(client, result),
  });
}

/** The code step after the password. */
export function useCodeSignIn() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.signInWithCode,
    onSuccess: (me) => recordSignIn(client, me),
  });
}

/** Signed in at last (after enrolment): the account, and nothing pending. */
export function finishSignIn(client: QueryClient, me: MeResponse): void {
  recordSignIn(client, me);
}

/**
 * "Create my tree": one request that creates the account, the tree, the family and the update-check choice together. The
 * answer is the account or, always for the first account (a SuperAdmin), { next: 'enrol' }; nothing else is sent afterwards,
 * because a half-signed-in session reaches nothing but enrolment (ADR 0043).
 */
export function useSetup() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (request: SetupRequest) => api.setup(request),
    onSuccess: (result: SetupResult) => {
      client.setQueryData(setupStatusKey, { needsSetup: false });
      // Single sign-on is on (step 56): no session; the wizard says to sign in with the provider.
      if (isSetupSignInWithProvider(result)) {
        client.setQueryData(setupSsoKey, result);
        return;
      }
      recordSignIn(client, result);
    },
  });
}
/** Query keys that hold nothing private: setup status, who is signed in, and the public version/health. */
const KEPT_ON_SIGN_OUT = new Set(['setup', 'auth', 'api']);

export function useLogout() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.logout,
    // Whatever happened on the server, this browser stops showing a signed-in person, and drops anything
    // it fetched for them (people, photos, ... as those pages arrive).
    onSettled: () => {
      client.removeQueries({ predicate: (query) => !KEPT_ON_SIGN_OUT.has(String(query.queryKey[0])) });
      client.setQueryData(meKey, null);
      client.setQueryData(pendingKey, null);
    },
  });
}

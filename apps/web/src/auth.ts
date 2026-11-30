// SPDX-License-Identifier: AGPL-3.0-or-later
import { isSignInNext } from '@kinship/shared';
import type { MeResponse, SessionStage, SetupRequest, SignInResult } from '@kinship/shared';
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

/** What "Create my tree" does: create the account, then (only when the switch was turned off) turn the update check off. */
export interface SetupRun {
  request: SetupRequest;
  checkUpdates: boolean;
}
export interface SetupResult {
  /** The account, or (always, for the first account, a SuperAdmin) { next: 'enrol' }. */
  me: SignInResult;
  /** The update-settings call failed: the check stays on, and the finish screen says so. */
  updateError?: unknown;
}

export function useSetup() {
  const client = useQueryClient();
  const finish = (me: SignInResult) => {
    client.setQueryData(setupStatusKey, { needsSetup: false });
    recordSignIn(client, me);
  };
  const mutation = useMutation({
    mutationFn: async ({ request, checkUpdates }: SetupRun): Promise<SetupResult> => {
      const me = await api.setup(request);
      if (checkUpdates) return { me };
      try {
        await api.updateUpdateSettings({ check: false });
        return { me };
      } catch (error) {
        return { me, updateError: error };
      }
    },
    // On a failure the page stays, so it can say so; "Continue" then calls finish.
    onSuccess: ({ me, updateError }) => {
      if (updateError === undefined) finish(me);
    },
  });
  return { mutation, finish };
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

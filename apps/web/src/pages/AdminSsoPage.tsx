// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Admin → Sign-in & SSO (step 56c, ADR 0044). SuperAdmin only (anyone else gets the not-found page; the API refuses them
// anyway). A read-only status, since the settings live in .env: on or off, the issuer, the provider name, the redirect URI
// with Copy, the group names, and whether your own break glass is ready; "Test discovery"; the break-glass steps (or, while
// off, how to turn it on); and what the provider changed, a page at a time. The client secret is never on this page, only
// whether one is set. Every value from the server is shown as text, never as HTML.
import type { AccountEvent, MessageKey, SsoAdminStatus, SsoDiscoveryReport, SsoGroupNames } from '@kinship/shared';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import * as api from '../api.js';
import { useSession } from '../auth.js';
import { ErrorState, Loading } from '../components/States.js';
import { t } from '../i18n.js';
import { errorMessage } from '../lib/errors.js';
import { formatMoment } from '../lib/timestamps.js';
import { NotFoundPage } from './NotFoundPage.js';

export const ssoStatusKey = ['admin', 'sso'] as const;
export const ssoEventsKey = ['admin', 'sso', 'events'] as const;

const ROLES: readonly (keyof SsoGroupNames)[] = ['superadmin', 'familyadmin', 'member', 'user'];

function Copy({ text }: { text: string }) {
  const [state, setState] = useState<'' | 'copied' | 'failed'>('');
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  };
  return (
    <>
      <button className="button" type="button" onClick={() => void copy()}>
        {t('ssoAdmin.copy')}
      </button>
      <span className="small muted copy-state" role="status">
        {state === 'copied' ? t('ssoAdmin.copied') : state === 'failed' ? t('ssoAdmin.copyFailed') : ''}
      </span>
    </>
  );
}

function yesNo(value: boolean): string {
  return value ? t('ssoAdmin.yes') : t('ssoAdmin.no');
}

function SettingsCard({ status }: { status: SsoAdminStatus }) {
  return (
    <section className="card stack" aria-labelledby="sso-settings">
      <h2 id="sso-settings">{t('ssoAdmin.settings')}</h2>
      <p className={status.enabled ? 'callout' : 'callout warn'} data-status="sso-state">
        {status.enabled ? t('ssoAdmin.on', { provider: status.providerName ?? '' }) : t('ssoAdmin.off')}
      </p>
      <dl className="facts">
        <dt>{t('ssoAdmin.issuer')}</dt>
        <dd className="mono wrap-anywhere">{status.issuer ?? t('ssoAdmin.notSet')}</dd>
        <dt>{t('ssoAdmin.providerName')}</dt>
        <dd>{status.providerName ?? t('ssoAdmin.notSet')}</dd>
        <dt>{t('ssoAdmin.redirectUri')}</dt>
        <dd>
          <span className="mono wrap-anywhere block">{status.redirectUri}</span>
          <Copy text={status.redirectUri} />
        </dd>
        <dt>{t('ssoAdmin.clientId')}</dt>
        <dd>{status.clientIdSet ? t('ssoAdmin.set') : t('ssoAdmin.notSet')}</dd>
        <dt>{t('ssoAdmin.clientSecret')}</dt>
        <dd>{status.clientSecretSet ? t('ssoAdmin.set') : t('ssoAdmin.notSet')}</dd>
        {status.scopes ? (
          <>
            <dt>{t('ssoAdmin.scopes')}</dt>
            <dd className="mono">{status.scopes.join(' ')}</dd>
          </>
        ) : null}
        <dt>{t('ssoAdmin.groupsClaim')}</dt>
        <dd className="mono">{status.groupsClaim}</dd>
      </dl>
      <h3>{t('ssoAdmin.groups')}</h3>
      <p className="small muted">{status.mapping ? t('ssoAdmin.mappingOn') : t('ssoAdmin.mappingOff')}</p>
      <dl className="facts">
        {ROLES.map((role) => (
          <div key={role} className="facts-row">
            <dt>{t(`role.${role}` as MessageKey)}</dt>
            <dd className={status.groups[role].length > 0 ? 'mono wrap-anywhere' : 'muted'}>
              {status.groups[role].length > 0 ? status.groups[role].join(', ') : t('ssoAdmin.notSet')}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function YouCard({ status }: { status: SsoAdminStatus }) {
  const ready = status.you.hasLocalPassword && status.you.hasAuthenticator;
  return (
    <section className="card stack" aria-labelledby="sso-you">
      <h2 id="sso-you">{t('ssoAdmin.you')}</h2>
      <dl className="facts">
        <dt>{t('ssoAdmin.you.password')}</dt>
        <dd data-status="you-password">{yesNo(status.you.hasLocalPassword)}</dd>
        <dt>{t('ssoAdmin.you.authenticator')}</dt>
        <dd data-status="you-authenticator">{yesNo(status.you.hasAuthenticator)}</dd>
      </dl>
      {ready ? (
        <p className="small muted">{t('ssoAdmin.you.ready')}</p>
      ) : (
        <p className="callout warn">
          {t('ssoAdmin.you.notReady')} <Link to="/settings">{t('sso.goToSettings')}</Link>
        </p>
      )}
    </section>
  );
}

function DiscoveryCard({ status }: { status: SsoAdminStatus }) {
  const test = useMutation({ mutationFn: api.testSsoDiscovery });
  const report: SsoDiscoveryReport | undefined = test.data;
  return (
    <section className="card stack" aria-labelledby="sso-discovery">
      <h2 id="sso-discovery">{t('ssoAdmin.discovery')}</h2>
      <p className="small muted">{t('ssoAdmin.discovery.help')}</p>
      <div className="actions wrap">
        <button
          className="button"
          type="button"
          disabled={test.isPending || status.issuer === null}
          onClick={() => test.mutate()}
        >
          {test.isPending ? t('ssoAdmin.discovery.testing') : t('ssoAdmin.discovery.test')}
        </button>
      </div>
      <div className="discovery-status" role="status">
        {report?.ok ? (
          <ul className="discovery-lines">
            <li data-status="discovery-issuer">
              {report.issuerMatches
                ? t('ssoAdmin.discovery.issuerMatches')
                : t('ssoAdmin.discovery.issuerDiffers', { advertised: report.advertisedIssuer })}
            </li>
            <li data-status="discovery-groups">
              {report.groupsScope || report.groupsClaim
                ? t('ssoAdmin.discovery.groups', {
                    what: [
                      report.groupsScope ? t('ssoAdmin.discovery.scope') : null,
                      report.groupsClaim ? t('ssoAdmin.discovery.claim', { claim: status.groupsClaim }) : null,
                    ]
                      .filter(Boolean)
                      .join(', '),
                  })
                : t('ssoAdmin.discovery.noGroups', { claim: status.groupsClaim })}
            </li>
          </ul>
        ) : null}
      </div>
      <div className="alert-slot" role="alert">
        {report && !report.ok ? (
          <div className="alert" data-status="discovery-error">
            {t('ssoAdmin.discovery.failed')} <span className="mono">{report.error}</span>
          </div>
        ) : test.isError ? (
          <div className="alert">{errorMessage(test.error)}</div>
        ) : null}
        {report?.ok && !report.issuerMatches ? <div className="alert">{t('ssoAdmin.discovery.fixIssuer')}</div> : null}
      </div>
    </section>
  );
}

function StepsCard({ enabled }: { enabled: boolean }) {
  return (
    <section className="card stack" aria-labelledby="sso-steps">
      <h2 id="sso-steps">{enabled ? t('ssoAdmin.breakGlass') : t('ssoAdmin.turnOn')}</h2>
      {enabled ? (
        <ol className="restore-steps">
          <li>{t('ssoAdmin.breakGlass.1')}</li>
          <li>{t('ssoAdmin.breakGlass.2')}</li>
          <li>{t('ssoAdmin.breakGlass.3')}</li>
          <li>{t('ssoAdmin.breakGlass.4')}</li>
        </ol>
      ) : (
        <>
          <p>{t('ssoAdmin.offWhy')}</p>
          <ol className="restore-steps">
            <li>{t('ssoAdmin.turnOn.1')}</li>
            <li>{t('ssoAdmin.turnOn.2')}</li>
            <li>{t('ssoAdmin.turnOn.3')}</li>
            <li>{t('ssoAdmin.turnOn.4')}</li>
          </ol>
        </>
      )}
    </section>
  );
}

function eventText(event: AccountEvent): string {
  const role = (value: string | null) => (value ? t(`role.${value}` as MessageKey) : '');
  const vars = { name: event.displayName, from: role(event.fromRole), to: role(event.toRole) };
  if (event.kind === 'identity_linked') {
    return t(`ssoAdmin.event.identity_linked.${event.detail ?? 'new'}` as MessageKey, vars);
  }
  return t(`ssoAdmin.event.${event.kind}` as MessageKey, vars);
}

function EventsCard() {
  const events = useInfiniteQuery({
    queryKey: ssoEventsKey,
    queryFn: ({ pageParam, signal }) => api.fetchAccountEvents(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const rows = events.data?.pages.flatMap((page) => page.events) ?? [];
  return (
    <section className="card stack" aria-labelledby="sso-events">
      <h2 id="sso-events">{t('ssoAdmin.events')}</h2>
      <p className="small muted">{t('ssoAdmin.events.help')}</p>
      {events.isPending ? <Loading /> : null}
      {events.isError ? <ErrorState error={events.error} onRetry={() => void events.refetch()} /> : null}
      {events.isSuccess && rows.length === 0 ? <p className="muted">{t('ssoAdmin.events.none')}</p> : null}
      {rows.length > 0 ? (
        <ul className="sso-events">
          {rows.map((event) => (
            <li key={event.id}>
              <span className="muted small block">{formatMoment(event.at)}</span>
              {eventText(event)}
            </li>
          ))}
        </ul>
      ) : null}
      {events.hasNextPage ? (
        <div className="actions">
          <button
            className="button"
            type="button"
            disabled={events.isFetchingNextPage}
            onClick={() => void events.fetchNextPage()}
          >
            {events.isFetchingNextPage ? t('ssoAdmin.events.loading') : t('ssoAdmin.events.more')}
          </button>
        </div>
      ) : null}
    </section>
  );
}

export function AdminSsoPage() {
  const session = useSession(false);
  const superAdmin = session.data?.user.role === 'superadmin';
  const status = useQuery({
    queryKey: ssoStatusKey,
    queryFn: ({ signal }) => api.fetchSsoStatus(signal),
    enabled: superAdmin,
  });
  if (session.isPending) return <Loading />;
  if (!superAdmin) return <NotFoundPage />;
  return (
    <div className="stack sso-admin">
      <h1>{t('ssoAdmin.title')}</h1>
      {status.isPending ? <Loading /> : null}
      {status.isError ? <ErrorState error={status.error} onRetry={() => void status.refetch()} /> : null}
      {status.data ? (
        <>
          <SettingsCard status={status.data} />
          <YouCard status={status.data} />
          <DiscoveryCard status={status.data} />
          <StepsCard enabled={status.data.enabled} />
          <EventsCard />
        </>
      ) : null}
    </div>
  );
}

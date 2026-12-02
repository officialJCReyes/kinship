// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Deployment (account menu, SuperAdmin only; ADR 0041): live facts about how this install runs, then a short and true "How it
// runs". Anyone else sees a plain "only the SuperAdmin" message (the API answers them 403 too). Nothing secret ever reaches this
// page: a key or a passphrase is only "set" or "missing", the database is its version and one sentence about the app role. Every
// value from the server is shown as text, never as HTML. Each status sentence sits in an element of its own, so it can be
// matched exactly.
import type { DeploymentJob, DeploymentStatus, MessageKey } from '@kinship/shared';
import { en } from '@kinship/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import * as api from '../api.js';
import { useSession } from '../auth.js';
import { ErrorState, Loading } from '../components/States.js';
import { t } from '../i18n.js';
import { formatInstant } from '../lib/backups.js';

export const deploymentKey = ['admin', 'deployment'] as const;

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const when = (iso: string) => formatInstant(iso, zone());

/** The date part of an ISO build time; anything else is "unknown" (as on About). */
function builtOn(value: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : t('deployment.versions.unknown');
}

/** A job we have a name for; the runner's own name otherwise. */
function jobName(name: string): string {
  const key = `deployment.job.${name}`;
  return key in en ? t(key as MessageKey) : name;
}

function Forbidden() {
  return (
    <div className="stack">
      <h1>{t('deployment.title')}</h1>
      <p className="alert" role="alert" data-status="forbidden">
        {t('deployment.forbidden')}
      </p>
    </div>
  );
}

function Card({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="card stack deployment-card" aria-labelledby={`deployment-${id}`}>
      <h2 id={`deployment-${id}`}>{title}</h2>
      {children}
    </section>
  );
}

function VersionsCard({ versions }: { versions: DeploymentStatus['versions'] }) {
  return (
    <Card id="versions" title={t('deployment.versions')}>
      <dl className="facts">
        <dt>{t('deployment.versions.web')}</dt>
        <dd className="mono">{versions.web ?? t('deployment.versions.webNotSeen')}</dd>
        <dt>{t('deployment.versions.api')}</dt>
        <dd className="mono">{versions.api}</dd>
        <dt>{t('deployment.versions.schema')}</dt>
        <dd className="mono">{versions.schema ?? t('deployment.versions.unknown')}</dd>
        <dt>{t('deployment.versions.commit')}</dt>
        <dd className="mono">{versions.commit}</dd>
        <dt>{t('deployment.versions.built')}</dt>
        <dd className="mono">{builtOn(versions.buildDate)}</dd>
      </dl>
    </Card>
  );
}

function SiteCard({ site }: { site: DeploymentStatus['site'] }) {
  return (
    <Card id="site" title={t('deployment.site')}>
      <dl className="facts">
        <dt>{t('deployment.site.publicUrl')}</dt>
        <dd className="mono">{site.publicUrl}</dd>
        <dt>{t('deployment.site.trustProxy')}</dt>
        <dd>{t(`deployment.site.trustProxy.${site.trustProxy}`)}</dd>
      </dl>
      {site.publicUrlWarning ? (
        <p className="alert small" role="alert" data-status="public-url">
          {t(`deployment.site.publicUrl.${site.publicUrlWarning}`)}
        </p>
      ) : null}
      {site.httpsNotSeen ? (
        <p className="alert small" role="alert" data-status="https-not-seen">
          {t('deployment.site.httpsNotSeen')}
        </p>
      ) : null}
    </Card>
  );
}

function DatabaseCard({ database }: { database: DeploymentStatus['database'] }) {
  return (
    <Card id="database" title={t('deployment.database')}>
      <dl className="facts">
        <dt>{t('deployment.database.version')}</dt>
        <dd className="mono">{database.version ?? t('deployment.versions.unknown')}</dd>
        <dt>{t('deployment.database.appRole')}</dt>
        <dd>
          <span className={database.appRoleSafe ? 'pill ok' : 'pill crit'}>
            {database.appRoleSafe ? t('deployment.jobs.ok') : t('deployment.jobs.error')}
          </span>
        </dd>
      </dl>
      <p
        className={database.appRoleSafe ? 'small' : 'alert small'}
        role={database.appRoleSafe ? undefined : 'alert'}
        data-status="app-role"
      >
        {t(
          `deployment.database.appRole.${database.appRoleSafe ? 'ok' : database.appRole === 'ok' ? 'error' : database.appRole}`,
        )}
      </p>
    </Card>
  );
}

function FilesCard({ files }: { files: DeploymentStatus['files'] }) {
  const ok = files.state === 'ready';
  return (
    <Card id="files" title={t('deployment.files')}>
      <dl className="facts">
        <dt>{t('deployment.files.state')}</dt>
        <dd>
          <span className={ok ? 'pill ok' : 'pill crit'} data-status="files">
            {t(`deployment.files.state.${files.state}`)}
          </span>
        </dd>
        <dt>{t('deployment.files.keyId')}</dt>
        <dd className={files.keyId ? 'mono' : undefined}>{files.keyId ?? t('deployment.files.keyId.none')}</dd>
        <dt>{t('deployment.files.folder')}</dt>
        <dd className="mono">{files.folder}</dd>
      </dl>
    </Card>
  );
}

function scheduleText(backups: NonNullable<DeploymentStatus['backups']>): string {
  if (!backups.enabled) return t('deployment.backups.switchedOff');
  if (backups.schedule === 'off') return t('deployment.backups.schedule.off');
  const vars = { time: backups.time, zone: backups.timeZone };
  if (backups.schedule === 'weekly') {
    const day = `backups.weekday.${backups.weekday}`;
    return t('deployment.backups.schedule.weekly', { ...vars, day: day in en ? t(day as MessageKey) : '' });
  }
  return t('deployment.backups.schedule.daily', vars);
}

function BackupsCard({ backups }: { backups: DeploymentStatus['backups'] }) {
  return (
    <Card id="backups" title={t('deployment.backups')}>
      {backups ? (
        <dl className="facts">
          <dt>{t('deployment.backups.schedule')}</dt>
          <dd>{scheduleText(backups)}</dd>
          <dt>{t('deployment.backups.folder')}</dt>
          <dd className="mono">{backups.folder}</dd>
          <dt>{t('deployment.backups.passphrase')}</dt>
          <dd>
            <span className={backups.passphrase === 'set' ? 'pill ok' : 'pill crit'} data-status="backup-passphrase">
              {t(`deployment.backups.passphrase.${backups.passphrase}`)}
            </span>
          </dd>
        </dl>
      ) : (
        <p className="muted" data-status="backups">
          {t('deployment.backups.notSetUp')}
        </p>
      )}
    </Card>
  );
}

function MailCard({ mail }: { mail: DeploymentStatus['mail'] }) {
  return (
    <Card id="mail" title={t('deployment.mail')}>
      <dl className="facts">
        <dt>{t('deployment.mail.provider')}</dt>
        <dd>
          <span className={mail.provider === 'off' ? 'pill gray' : 'pill ok'} data-status="mail">
            {t(`deployment.mail.provider.${mail.provider}`)}
          </span>
        </dd>
        {mail.from ? (
          <>
            <dt>{t('deployment.mail.from')}</dt>
            <dd className="mono">{mail.from}</dd>
          </>
        ) : null}
        <dt>{t('deployment.mail.queued')}</dt>
        <dd>{mail.queued}</dd>
        <dt>{t('deployment.mail.failed')}</dt>
        <dd>{mail.failedLastWeek}</dd>
      </dl>
      <Link className="deployment-link" to="/admin/storage">
        {t('deployment.mail.more')}
      </Link>
    </Card>
  );
}

/** Single sign-on (step 56c): on or off, the issuer's host, the redirect URI, how the last discovery went. Never a secret. */
function SsoCard({ sso }: { sso: DeploymentStatus['sso'] }) {
  const pill = sso.discovery === 'ok' ? 'pill ok' : sso.discovery === 'failed' ? 'pill crit' : 'pill gray';
  return (
    <Card id="sso" title={t('deployment.sso')}>
      <dl className="facts">
        <dt>{t('deployment.sso.state')}</dt>
        <dd data-status="sso">{sso.enabled ? t('deployment.sso.on') : t('deployment.sso.off')}</dd>
        {sso.enabled ? (
          <>
            <dt>{t('deployment.sso.issuer')}</dt>
            <dd className="mono">{sso.issuerHost ?? t('deployment.versions.unknown')}</dd>
            <dt>{t('deployment.sso.redirectUri')}</dt>
            <dd className="mono wrap-anywhere">{sso.redirectUri}</dd>
            <dt>{t('deployment.sso.discovery')}</dt>
            <dd>
              <span className={pill} data-status="sso-discovery">
                {t(`deployment.sso.discovery.${sso.discovery}`)}
              </span>
              {sso.discoveryAt ? <span className="muted small block">{when(sso.discoveryAt)}</span> : null}
            </dd>
          </>
        ) : null}
      </dl>
    </Card>
  );
}

function UpdatesCard({ updateCheck }: { updateCheck: DeploymentStatus['updateCheck'] }) {
  return (
    <Card id="updates" title={t('deployment.updates')}>
      <p data-status="update-check">{updateCheck.enabled ? t('deployment.updates.on') : t('deployment.updates.off')}</p>
      <Link className="deployment-link" to="/admin/updates">
        {t('deployment.updates.more')}
      </Link>
    </Card>
  );
}

function JobResult({ job }: { job: DeploymentJob }) {
  if (job.lastStartedAt === null) return <span className="pill gray">{t('deployment.jobs.notYet')}</span>;
  if (job.ok === null) return <span className="pill gray">{t('deployment.jobs.running')}</span>;
  if (job.ok) return <span className="pill ok">{t('deployment.jobs.ok')}</span>;
  return <span className="pill crit">{t('deployment.jobs.error')}</span>;
}

function JobsCard({ jobs }: { jobs: DeploymentJob[] }) {
  return (
    <Card id="jobs" title={t('deployment.jobs')}>
      <p className="muted small">{t('deployment.jobs.note')}</p>
      <dl className="facts">
        {jobs.map((job) => (
          <div key={job.name} className="deployment-job" data-job={job.name}>
            <dt>{jobName(job.name)}</dt>
            <dd>
              <span className="block">
                <JobResult job={job} />{' '}
                {job.lastStartedAt ? <span className="muted small">{when(job.lastStartedAt)}</span> : null}
              </span>
              {job.error ? <span className="mono small block mail-error">{job.error}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function HowItRuns() {
  return (
    <section className="card stack" aria-labelledby="deployment-how">
      <h2 id="deployment-how">{t('deployment.how')}</h2>
      <ul className="deployment-how">
        <li>{t('deployment.how.containers')}</li>
        <li>{t('deployment.how.port')}</li>
        <li>{t('deployment.how.migrations')}</li>
        <li>{t('deployment.how.jobs')}</li>
      </ul>
    </section>
  );
}

function DeploymentCards() {
  const status = useQuery({ queryKey: deploymentKey, queryFn: ({ signal }) => api.fetchDeployment(signal) });
  if (status.isPending) return <Loading />;
  if (status.isError) {
    if (status.error instanceof api.ApiError && status.error.status === 403) {
      return (
        <p className="alert" role="alert" data-status="forbidden">
          {t('deployment.forbidden')}
        </p>
      );
    }
    return <ErrorState error={status.error} onRetry={() => void status.refetch()} />;
  }
  const d = status.data;
  return (
    <>
      <div className="storage-columns">
        <VersionsCard versions={d.versions} />
        <SiteCard site={d.site} />
        <DatabaseCard database={d.database} />
        <FilesCard files={d.files} />
        <BackupsCard backups={d.backups} />
        <MailCard mail={d.mail} />
        <SsoCard sso={d.sso} />
        <UpdatesCard updateCheck={d.updateCheck} />
        <JobsCard jobs={d.jobs} />
      </div>
      <HowItRuns />
    </>
  );
}

export function DeploymentPage() {
  const session = useSession(false);
  if (session.isPending) return <Loading />;
  if (session.data?.user.role !== 'superadmin') return <Forbidden />;
  return (
    <div className="stack">
      <div>
        <h1>{t('deployment.title')}</h1>
        <p className="muted">{t('deployment.intro')}</p>
      </div>
      <DeploymentCards />
    </div>
  );
}

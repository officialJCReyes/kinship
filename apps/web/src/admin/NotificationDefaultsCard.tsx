// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Admin -> Storage & email -> Notification defaults (step 57b, ADR 0045): what an account gets until it chooses for itself, and
// the notification time zone. SuperAdmin only (the page and the API both check). Nothing here is a secret. With email not set
// up the email defaults (birthdays by email, the weekly digest) are not shown and not sent.
import { BIRTHDAY_LEADS } from '@kinship/shared';
import type {
  BirthdayLead,
  MessageKey,
  NotificationDefaultsPatch,
  NotificationDefaultsResponse,
} from '@kinship/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import * as api from '../api.js';
import { SelectField } from '../components/SelectField.js';
import { ErrorState, Loading } from '../components/States.js';
import { t } from '../i18n.js';
import { errorMessage } from '../lib/errors.js';

export const notificationDefaultsKey = ['admin', 'notification-defaults'] as const;

/** Every zone the browser knows, UTC first, with the one in use added if it is not among them. */
function zones(chosen: string | null): string[] {
  const known = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return [...new Set(['UTC', ...(chosen ? [chosen] : []), ...known])];
}

function Box({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  const id = useId();
  return (
    <div className="option">
      <input id={id} type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>
        <label htmlFor={id}>{label}</label>
      </span>
    </div>
  );
}

function Form({ saved }: { saved: NotificationDefaultsResponse }) {
  const client = useQueryClient();
  // What the SuperAdmin changed and has not saved yet; only that is sent.
  const [patch, setPatch] = useState<NotificationDefaultsPatch>({});
  const save = useMutation({
    mutationFn: api.saveNotificationDefaults,
    onSuccess: (answer) => {
      client.setQueryData(notificationDefaultsKey, answer);
      setPatch({});
    },
  });
  const change = (next: NotificationDefaultsPatch) => {
    save.reset();
    setPatch((old) => ({ ...old, ...next }));
  };
  const values = { ...saved.defaults, ...patch };
  const zone = patch.timeZone !== undefined ? patch.timeZone : saved.timeZone;
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate(patch);
  };
  return (
    <form className="stack" onSubmit={onSubmit}>
      <SelectField
        label={t('notifyDefaults.lead')}
        value={values.birthdayLead}
        onChange={(event) => change({ birthdayLead: event.target.value as BirthdayLead })}
      >
        {BIRTHDAY_LEADS.map((lead) => (
          <option key={lead} value={lead}>
            {t(`notifySettings.lead.${lead}` as MessageKey)}
          </option>
        ))}
      </SelectField>
      <Box
        label={t('notifyDefaults.birthdayInApp')}
        checked={values.birthdayInApp}
        onChange={(birthdayInApp) => change({ birthdayInApp })}
      />
      {saved.mail ? (
        <Box
          label={t('notifyDefaults.birthdayEmail')}
          checked={values.birthdayEmail}
          onChange={(birthdayEmail) => change({ birthdayEmail })}
        />
      ) : null}
      <Box
        label={t('notifyDefaults.remembranceInApp')}
        checked={values.remembranceInApp}
        onChange={(remembranceInApp) => change({ remembranceInApp })}
      />
      {saved.mail ? (
        <Box label={t('notifyDefaults.digest')} checked={values.digest} onChange={(digest) => change({ digest })} />
      ) : null}
      <SelectField
        label={t('notifyDefaults.timeZone')}
        help={t('notifyDefaults.timeZoneHelp')}
        value={zone ?? ''}
        onChange={(event) => change({ timeZone: event.target.value || null })}
      >
        <option value="">{t('notifyDefaults.timeZone.install', { zone: saved.installTimeZone })}</option>
        {zones(zone).map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </SelectField>
      <div className="row">
        <button className="button primary" type="submit" disabled={save.isPending || Object.keys(patch).length === 0}>
          {save.isPending ? t('notifyDefaults.saving') : t('notifyDefaults.save')}
        </button>
      </div>
      <div role="status">{save.isSuccess ? t('notifyDefaults.saved') : ''}</div>
      {save.isError ? (
        <div className="alert" role="alert">
          {errorMessage(save.error)}
        </div>
      ) : null}
    </form>
  );
}

export function NotificationDefaultsCard() {
  const titleId = useId();
  const query = useQuery({
    queryKey: notificationDefaultsKey,
    queryFn: ({ signal }) => api.fetchNotificationDefaults(signal),
  });
  return (
    <section className="card stack" aria-labelledby={titleId}>
      <h2 id={titleId}>{t('notifyDefaults.title')}</h2>
      <p className="muted">{t('notifyDefaults.intro')}</p>
      {query.isPending ? <Loading /> : null}
      {query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : null}
      {query.data ? <Form saved={query.data} /> : null}
    </section>
  );
}

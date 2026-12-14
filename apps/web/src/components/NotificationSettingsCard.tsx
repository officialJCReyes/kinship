// SPDX-License-Identifier: AGPL-3.0-or-later
//
// My settings -> Notifications (step 57b, ADR 0045). Each choice is a list whose first entry says that it follows the install
// default, and what that default is now. A change saves at once, like the rest of the page. With email not set up the email
// choices (birthdays by email, the weekly digest) are not shown (whatever is stored is sent back unchanged) and the bell works
// as always.
import { BIRTHDAY_LEADS } from '@kinship/shared';
import type { BirthdayLead, MessageKey, NotificationChoices, NotificationSettingsResponse } from '@kinship/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId } from 'react';
import * as api from '../api.js';
import { t } from '../i18n.js';
import { errorMessage } from '../lib/errors.js';
import { SelectField } from './SelectField.js';
import { ErrorState, Loading } from './States.js';

export const notificationSettingsKey = ['notification-settings'] as const;

const onOff = (value: boolean) => t(value ? 'notifySettings.on' : 'notifySettings.off');
const follow = (value: string) => t('notifySettings.follow', { value });
const leadName = (lead: BirthdayLead) => t(`notifySettings.lead.${lead}` as MessageKey);

/** On, off, or follow the default (null). */
function Switch({
  label,
  help,
  value,
  fallback,
  onChange,
}: {
  label: string;
  help?: string;
  value: boolean | null;
  fallback: boolean;
  onChange: (value: boolean | null) => void;
}) {
  return (
    <SelectField
      label={label}
      help={help}
      value={value === null ? '' : value ? 'on' : 'off'}
      onChange={(event) => onChange(event.target.value === '' ? null : event.target.value === 'on')}
    >
      <option value="">{follow(onOff(fallback))}</option>
      <option value="on">{onOff(true)}</option>
      <option value="off">{onOff(false)}</option>
    </SelectField>
  );
}

export function NotificationSettingsCard() {
  const client = useQueryClient();
  const titleId = useId();
  const query = useQuery({
    queryKey: notificationSettingsKey,
    queryFn: ({ signal }) => api.fetchNotificationSettings(signal),
  });
  const save = useMutation({
    mutationFn: api.saveNotificationSettings,
    // One at a time, in the order chosen: each request carries the whole set.
    scope: { id: 'notification-settings' },
    onMutate: (choices: NotificationChoices) => {
      client.setQueryData<NotificationSettingsResponse>(notificationSettingsKey, (old) => old && { ...old, choices });
    },
    onSuccess: (answer) => client.setQueryData(notificationSettingsKey, answer),
    onError: () => client.invalidateQueries({ queryKey: notificationSettingsKey }),
  });
  const data = query.data;
  const change = (patch: Partial<NotificationChoices>) => {
    // From the newest value held, so two quick changes both stay.
    const latest = client.getQueryData<NotificationSettingsResponse>(notificationSettingsKey);
    if (latest) save.mutate({ ...latest.choices, ...patch });
  };

  return (
    <section className="card settings-card" aria-labelledby={titleId}>
      <h2 id={titleId}>{t('notifySettings.title')}</h2>
      <p className="muted">{t('notifySettings.intro')}</p>
      {query.isPending ? <Loading /> : null}
      {query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : null}
      {data ? (
        <>
          <SelectField
            label={t('notifySettings.lead')}
            value={data.choices.birthdayLead ?? ''}
            onChange={(event) => change({ birthdayLead: (event.target.value || null) as BirthdayLead | null })}
          >
            <option value="">{follow(leadName(data.defaults.birthdayLead))}</option>
            {BIRTHDAY_LEADS.map((lead) => (
              <option key={lead} value={lead}>
                {leadName(lead)}
              </option>
            ))}
          </SelectField>
          <Switch
            label={t('notifySettings.birthdayInApp')}
            value={data.choices.birthdayInApp}
            fallback={data.defaults.birthdayInApp}
            onChange={(birthdayInApp) => change({ birthdayInApp })}
          />
          {data.mail ? (
            <Switch
              label={t('notifySettings.birthdayEmail')}
              value={data.choices.birthdayEmail}
              fallback={data.defaults.birthdayEmail}
              onChange={(birthdayEmail) => change({ birthdayEmail })}
            />
          ) : null}
          <Switch
            label={t('notifySettings.remembranceInApp')}
            help={t('notifySettings.remembranceHelp')}
            value={data.choices.remembranceInApp}
            fallback={data.defaults.remembranceInApp}
            onChange={(remembranceInApp) => change({ remembranceInApp })}
          />
          {data.mail ? (
            <Switch
              label={t('notifySettings.digest')}
              help={t('notifySettings.digestHelp')}
              value={data.choices.digest}
              fallback={data.defaults.digest}
              onChange={(digest) => change({ digest })}
            />
          ) : null}
          <div className="muted field-help">
            {t('notifySettings.timing')} {data.mail ? t('notifySettings.securityNote') : null}
          </div>
        </>
      ) : null}
      <div className="sr-only" role="status">
        {save.isSuccess ? t('notifySettings.saved') : ''}
      </div>
      {save.isError ? (
        <div className="alert" role="alert">
          {t('notifySettings.saveFailed')} {errorMessage(save.error)}
        </div>
      ) : null}
    </section>
  );
}

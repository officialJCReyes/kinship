// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "This is someone on the tree" (ADR 0048): an unknown parent turns out to be a real person who is on the tree already. Admins
// only. The server says what would change (GET /api/people/:id/replacement makes the change and rolls it back); nothing is worked
// out here, and nothing is saved before "Replace".
import type { Person, ReplacementPreview } from '@kinship/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import * as api from '../api.js';
import { ActionButton } from '../components/ActionButton.js';
import { Dialog } from '../components/Dialog.js';
import { ErrorState } from '../components/States.js';
import { PersonPicker } from '../components/PersonPicker.js';
import { t } from '../i18n.js';
import { formatDate } from '../lib/dates.js';
import { errorMessage, warningTexts } from '../lib/errors.js';
import { statusName } from '../lib/labels.js';
import { displayName } from '../lib/names.js';
import { useNotices } from '../notices.js';
import { usePersonDetail, useRefreshPeople } from './queries.js';

/** The choice of keeping the other parent as they are, among the relationships that could be joined. */
const KEEP = 'keep';

function useReplacementPreview(placeholderId: string, personId: string | null, unionId: string | null) {
  return useQuery({
    queryKey: ['people', 'replacement', placeholderId, personId, unionId],
    queryFn: ({ signal }) => api.fetchReplacement(placeholderId, { personId: personId as string, unionId }, signal),
    enabled: personId !== null,
    // Always asked again: someone may have changed the family since, and this is what the admin confirms.
    gcTime: 0,
    staleTime: 0,
  });
}

const namesOf = (people: readonly Person[]) => people.map((p) => displayName(p)).join(', ');

/** The change in plain sentences. */
function Summary({ preview }: { preview: ReplacementPreview }) {
  const name = displayName(preview.person);
  const children = [...new Map(preview.children.map(({ child }) => [child.id, child])).values()];
  return (
    <div data-testid="replacement-summary">
      <p>{t('replaceParent.willChange')}</p>
      <ul>
        {children.length > 0 ? (
          <li>
            {t(children.length === 1 ? 'replaceParent.children.one' : 'replaceParent.children.many', {
              names: namesOf(children),
              name,
            })}
          </li>
        ) : null}
        {preview.relationships.map((entry) => (
          <li key={entry.from.id}>
            {entry.outcome === 'joined'
              ? t('replaceParent.joined', { name, partner: displayName(entry.partner) })
              : t('replaceParent.created', {
                  name,
                  partner: displayName(entry.partner),
                  status: statusName(entry.from.status),
                })}
            {entry.detailsLost ? ` ${t('replaceParent.detailsLost')}` : ''}
          </li>
        ))}
        {preview.labels > 0 ? <li>{t('replaceParent.labels', { name })}</li> : null}
        <li>
          {t(preview.removed.length === 1 ? 'replaceParent.removed.one' : 'replaceParent.removed.many', {
            names: namesOf(preview.removed),
          })}
        </li>
      </ul>
      {warningTexts(preview.warnings).map((text, index) => (
        <p key={index} className="notice warning">
          {text}
        </p>
      ))}
      <p className="muted">{t('replaceParent.noUndo')}</p>
    </div>
  );
}

export function ReplaceParentDialog({
  placeholder,
  onClose,
  onReplaced,
}: {
  placeholder: Person;
  onClose: () => void;
  /** The unknown parent is gone: go somewhere that still exists. Not needed on another person's page. */
  onReplaced?: (person: Person) => void;
}) {
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const [person, setPerson] = useState<Person | null>(null);
  const [choice, setChoice] = useState<string | null>(null);
  const detail = usePersonDetail(placeholder.id);

  const first = useReplacementPreview(placeholder.id, person?.id ?? null, null);
  const unionId = choice === null || choice === KEEP ? null : choice;
  const chosen = useReplacementPreview(placeholder.id, unionId === null ? null : (person?.id ?? null), unionId);
  const choices = first.data?.choices ?? [];
  // Several relationships with a parent who is known: one of them it has to be.
  const mustJoin = first.data?.refusal?.code === 'union_ambiguous';
  const undecided = choices.length > 0 && choice === null;
  const query = unionId === null ? first : chosen;
  const preview = undecided ? undefined : query.data;

  const save = useMutation({
    mutationFn: (picked: Person) =>
      api.replaceParent(placeholder.id, { personId: picked.id, ...(unionId === null ? {} : { unionId }) }),
  });

  const name = displayName(placeholder);
  const known = detail.data;
  // The people it can never be; the server refuses their descendants too, and says why.
  const excludeIds = known
    ? [
        placeholder.id,
        ...known.unions.flatMap((union) => [...union.partnerIds, ...union.children.map((child) => child.id)]),
        ...known.singleParentChildren.map((child) => child.id),
      ]
    : [placeholder.id];

  const refusalText = (code: string, childId: unknown) => {
    const child = first.data?.children.find((entry) => entry.child.id === childId)?.child;
    const reason = t(`error.${code}` as Parameters<typeof t>[0]);
    return child ? t('replaceParent.refused', { name: displayName(child), reason }) : reason;
  };
  const saveError = save.error
    ? save.error instanceof api.ApiError && save.error.code && typeof save.error.details.childId === 'string'
      ? refusalText(save.error.code, save.error.details.childId)
      : errorMessage(save.error)
    : null;

  const replace = async (picked: Person) => {
    const done = await save.mutateAsync(picked).catch(() => null);
    if (!done) return;
    notify('success', t('notice.parentReplaced', { name: displayName(done.person) }));
    onClose();
    // Leave first: refreshing the page of someone who is gone would only show an error.
    onReplaced?.(done.person);
    await refresh();
  };

  return (
    <Dialog title={t('replaceParent.title', { name })} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (person && preview && !preview.refusal && !save.isPending) void replace(person);
        }}
      >
        <p className="muted">{t('replaceParent.help')}</p>
        <PersonPicker
          label={t('replaceParent.find')}
          value={person}
          excludeIds={excludeIds}
          onChange={(next) => {
            setPerson(next);
            setChoice(null);
            save.reset();
          }}
        />
        {person && choices.length > 0 ? (
          <fieldset className="choice link-children">
            <legend>{t('replaceParent.otherParent')}</legend>
            {choices.map(({ union, partner }) => {
              const start = formatDate(union.start);
              return (
                <label key={union.id}>
                  <input
                    type="radio"
                    name="replace-other"
                    checked={choice === union.id}
                    onChange={() => {
                      setChoice(union.id);
                      save.reset();
                    }}
                  />{' '}
                  {displayName(partner)}
                  <span className="muted">
                    {' '}
                    · {statusName(union.status)}
                    {start ? ` · ${start}` : ''}
                  </span>
                </label>
              );
            })}
            {mustJoin ? null : (
              <label>
                <input
                  type="radio"
                  name="replace-other"
                  checked={choice === KEEP}
                  onChange={() => {
                    setChoice(KEEP);
                    save.reset();
                  }}
                />{' '}
                {t('replaceParent.keepUnknown', {
                  name: first.data?.relationships[0] ? displayName(first.data.relationships[0].other) : '',
                })}
              </label>
            )}
          </fieldset>
        ) : null}
        {person && query.isPending ? (
          <p className="muted" role="status">
            {t('replaceParent.checking')}
          </p>
        ) : null}
        {person && query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : null}
        {preview?.refusal ? (
          <div className="alert" role="alert">
            {refusalText(preview.refusal.code, preview.refusal.childId)}
          </div>
        ) : preview ? (
          <Summary preview={preview} />
        ) : null}
        {saveError ? (
          <div className="alert" role="alert">
            {saveError}
          </div>
        ) : null}
        <div className="actions">
          <ActionButton onClick={onClose}>{t('common.cancel')}</ActionButton>
          <button
            className="button primary"
            type="submit"
            disabled={!preview || preview.refusal !== null || query.isFetching || save.isPending}
          >
            {save.isPending ? t('common.saving') : t('replaceParent.submit')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

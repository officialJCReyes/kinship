// SPDX-License-Identifier: AGPL-3.0-or-later
import { getDisplay } from '../lib/display.js';
import { displayName, displaySurname } from '../lib/names.js';
import type { AuthUser, Person, UnionWithChildren } from '@kinship/shared';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ActionButton } from '../components/ActionButton.js';
import { IconButton, IconLink } from '../components/IconButton.js';
import { AddPersonIcon, FamilyIcon, PencilIcon, ProfileIcon, SearchIcon } from '../components/icons.js';
import { t } from '../i18n.js';
import { peopleById } from '../lib/people.js';
import { researchLink } from '../lib/research.js';
import { customLabelPrefix, statusName, unionLabel } from '../lib/labels.js';
import { AddRelativeDialog } from '../people/AddRelative.js';
import { canEditUnion, isAdmin } from '../people/permissions.js';
import { EditPersonDialog } from '../people/PersonDialogs.js';
import { useFamilyAround, usePersonDetail } from '../people/queries.js';
import { ReplaceParentDialog } from '../people/ReplaceParent.js';
import { EditUnionDialog } from '../people/RelationshipDialogs.js';
import { ProfilePhotoControl } from '../people/ProfilePhotoControl.js';
import { Avatar } from '../components/Avatar.js';
import { initials, otherLeafLabel } from './family.js';
import type { Leaf } from './family.js';
import { PanelMore } from './PanelMore.js';
import { PanelRelationship } from './PanelRelationship.js';
import { bornLine, diedLine } from './panelFacts.js';
import type { FactLine } from './panelFacts.js';
import { recallPanelCollapsed, rememberPanelCollapsed } from './remember.js';

/** The surname part of the name shown differs from the birth surname (a married surname is in use). Not on the card. */
export function birthSurnameShown(person: Person): boolean {
  return getDisplay().nameForm === 'married' && displaySurname(person) !== displaySurname(person, 'maiden');
}

/** "Born Aug 26, 1994 (age 32)": the label in bold, the rest as text that wraps (long places are never cut off). */
function Fact({ line, className }: { line: FactLine | null; className: string }) {
  if (!line) return null;
  return (
    <div className={`panel-fact ${className}`}>
      <b>{line.label}</b> {line.text}
    </div>
  );
}

type Open =
  { kind: 'edit' } | { kind: 'replace' } | { kind: 'add' } | { kind: 'union'; union: UnionWithChildren } | null;

/** The person panel on the left of the chart: who is selected, what you can do, and their partners. */
export function TreePanel({
  personId,
  fallback,
  me,
  otherFamily,
  onOpenOther,
  onViewFamily,
  expandSignal,
}: {
  personId: string;
  fallback: Person | undefined;
  me: AuthUser;
  /** The selected person's other family (birth or adoptive), if they have one: the keyboard path to the second leaf. */
  otherFamily?: Leaf | undefined;
  onOpenOther?: (leaf: Leaf) => void;
  /** The View family button: the person's leaf target, or a flip to their family (TreePage decides). */
  onViewFamily?: (personId: string) => void;
  /** Changes when the panel should open (the search chose someone); the viewer's remembered choice is left alone. */
  expandSignal?: number;
}) {
  const [collapsed, setCollapsed] = useState(recallPanelCollapsed);
  // Open when asked (adjusting state while rendering, not in an effect).
  const [seenSignal, setSeenSignal] = useState(expandSignal ?? 0);
  if ((expandSignal ?? 0) !== seenSignal) {
    setSeenSignal(expandSignal ?? 0);
    setCollapsed(false);
  }
  const [open, setOpen] = useState<Open>(null);
  const navigate = useNavigate();
  const detail = usePersonDetail(personId);
  const around = useFamilyAround(personId);
  const person = detail.data?.person ?? fallback;
  const toggle = () => {
    rememberPanelCollapsed(!collapsed);
    setCollapsed(!collapsed);
  };

  if (collapsed) {
    return (
      <aside className="tree-panel collapsed" aria-label={t('tree.panel.label')}>
        <button
          className="button small"
          type="button"
          onClick={toggle}
          aria-expanded={false}
          aria-label={t('tree.panel.expand')}
          title={t('tree.panel.expand')}
        >
          »
        </button>
        {person ? (
          <Avatar
            photoMediaId={person.photoMediaId}
            avatarId={person.avatarId}
            initials={initials(person)}
            size="md"
            className="rail-avatar"
          />
        ) : null}
      </aside>
    );
  }

  const close = () => setOpen(null);
  const admin = isAdmin(me);
  const blocked = me.role === 'member' ? t('permission.memberOwnProfile') : t('permission.userReadOnly');
  const d = detail.data;
  const research = person ? researchLink(person, new Date()) : null;
  const names = peopleById(around.data);
  const nameOf = (id: string) => {
    const found = names.get(id);
    return found ? displayName(found) : t('person.unknown');
  };

  return (
    <aside className="tree-panel" aria-label={t('tree.panel.label')}>
      <div className="panel-top">
        <button
          className="button small"
          type="button"
          onClick={toggle}
          aria-expanded={true}
          aria-label={t('tree.panel.collapse')}
          title={t('tree.panel.collapse')}
        >
          «
        </button>
      </div>
      {person ? (
        <>
          <div className="panel-id">
            {person.isPlaceholder ? null : (
              <div className="profile-avatar">
                <Avatar
                  photoMediaId={person.photoMediaId}
                  avatarId={person.avatarId}
                  initials={initials(person)}
                  size="lg"
                />
                <ProfilePhotoControl person={person} canEdit={d?.permissions.edit === true} />
              </div>
            )}
            <div className="panel-id-text">
              <h2 className="panel-name">{displayName(person)}</h2>
              {person.isPlaceholder ? null : (
                // Places come with the Places fields (0.5); until then the lines carry dates and ages only.
                <div className="panel-facts">
                  <PanelRelationship person={person} mePersonId={me.personId} />
                  <Fact line={bornLine(person, new Date())} className="panel-born" />
                  <Fact line={diedLine(person)} className="panel-died" />
                </div>
              )}
            </div>
          </div>
          {birthSurnameShown(person) ? (
            <div className="muted panel-birth-surname">
              {t('tree.panel.birthSurname', { surname: displaySurname(person, 'maiden') })}
            </div>
          ) : null}
          {person.isPlaceholder ? (
            <>
              <p className="muted">{t('person.placeholderNote')}</p>
              {admin ? (
                <div className="actions">
                  <ActionButton small onClick={() => setOpen({ kind: 'replace' })}>
                    {t('replaceParent.action')}
                  </ActionButton>
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div className="pills">
                <span className={`pill ${person.deceased ? 'gray' : 'ok'}`}>
                  {person.deceased ? t('person.deceased') : t('person.living')}
                </span>
              </div>
            </>
          )}
          <div
            className="panel-actions"
            role="group"
            aria-label={t('tree.panel.actions', { name: displayName(person) })}
          >
            <IconLink label={t('tree.panel.openProfile')} icon={<ProfileIcon />} to={`/people/${person.id}`} />
            <IconButton
              label={person.isPlaceholder ? t('person.addDetails') : t('profile.edit')}
              icon={<PencilIcon />}
              disabledReason={!d ? undefined : d.permissions.edit ? undefined : blocked}
              onClick={() => setOpen({ kind: 'edit' })}
              disabled={!d}
            />
            {person.isPlaceholder ? null : (
              <IconButton
                label={t('profile.addRelative')}
                icon={<AddPersonIcon />}
                disabledReason={!d ? undefined : admin || d.permissions.addChild ? undefined : blocked}
                onClick={() => setOpen({ kind: 'add' })}
                disabled={!d || !around.data}
              />
            )}
            {research ? (
              <IconLink
                label={t('tree.panel.research')}
                icon={<SearchIcon />}
                href={research}
                target="_blank"
                rel="noopener noreferrer"
              />
            ) : null}
            {onViewFamily && !person.isPlaceholder ? (
              <IconButton
                label={t('tree.panel.viewFamily', { name: person.givenName.trim() || displayName(person) })}
                icon={<FamilyIcon />}
                onClick={() => onViewFamily(person.id)}
              />
            ) : null}
            <PanelMore
              person={person}
              me={me}
              canEdit={d ? d.permissions.edit : null}
              editBlocked={blocked}
              onDeleted={() =>
                // Stay on the tree, centred on your own person; with no person of your own, the People page.
                void navigate(me.personId && me.personId !== person.id ? `/tree/${me.personId}` : '/people')
              }
            />
          </div>
          {otherFamily?.family && onOpenOther ? (
            <button
              className="button"
              type="button"
              aria-label={otherLeafLabel(person, otherFamily.family, otherFamily.count ?? 0)}
              onClick={() => onOpenOther(otherFamily)}
            >
              {t(`tree.panel.otherFamily.${otherFamily.family}`)}
            </button>
          ) : null}
          <h3 className="panel-heading">{t('tree.panel.partners')}</h3>
          {!d ? (
            <p className="muted" role="status">
              {t('tree.panel.loading')}
            </p>
          ) : d.unions.length === 0 ? (
            <p className="muted">{t('tree.panel.noPartners')}</p>
          ) : (
            <ul className="plain partner-list">
              {d.unions.map((union) => {
                const partnerId = union.partnerIds.find((id) => id !== person.id) ?? union.partnerIds[0];
                const partner = names.get(partnerId);
                return (
                  <li key={union.id} aria-label={t('union.cardLabel', { name: nameOf(partnerId) })}>
                    <div>
                      {unionLabel(union.status, partner?.gender ?? null, partner?.deceased ?? false)}:{' '}
                      <Link to={`/people/${partnerId}`}>{nameOf(partnerId)}</Link>{' '}
                      <span className="pill">{statusName(union.status)}</span>
                    </div>
                    <ActionButton
                      small
                      disabledReason={canEditUnion(me, union) ? undefined : blocked}
                      onClick={() => setOpen({ kind: 'union', union })}
                    >
                      {t('union.edit')}
                    </ActionButton>
                  </li>
                );
              })}
            </ul>
          )}
          {d && d.labels.length > 0 ? (
            <p className="muted panel-labels">
              {t('tree.panel.alsoKnownAs', {
                items: d.labels.map((entry) => `${customLabelPrefix(entry)} ${displayName(entry.other)}`).join('; '),
              })}
            </p>
          ) : null}
          {open?.kind === 'edit' ? <EditPersonDialog person={person} onClose={close} /> : null}
          {open?.kind === 'replace' ? (
            <ReplaceParentDialog
              placeholder={person}
              onClose={close}
              onReplaced={(real) => void navigate(`/tree/${real.id}`)}
            />
          ) : null}
          {open?.kind === 'add' && d && around.data ? (
            <AddRelativeDialog detail={d} tree={around.data} me={me} onClose={close} />
          ) : null}
          {open?.kind === 'union' ? (
            <EditUnionDialog
              union={open.union}
              names={[nameOf(open.union.partnerIds[0]), nameOf(open.union.partnerIds[1])]}
              onClose={close}
            />
          ) : null}
        </>
      ) : (
        <p className="muted" role="status">
          {t('tree.panel.loading')}
        </p>
      )}
    </aside>
  );
}

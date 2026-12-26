// SPDX-License-Identifier: AGPL-3.0-or-later
import { displayName } from '../lib/names.js';
import type {
  AuthUser,
  ChildLink,
  LinkKind,
  Person,
  PersonDetail,
  PersonLabel,
  TreeResponse,
  UnionWithChildren,
} from '@kinship/shared';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import * as api from '../api.js';
import { useSession } from '../auth.js';
import { ActionButton } from '../components/ActionButton.js';
import { Avatar } from '../components/Avatar.js';
import { Dialog } from '../components/Dialog.js';
import { ErrorState, Loading } from '../components/States.js';
import { t } from '../i18n.js';
import { formatDate, formatYear } from '../lib/dates.js';
import { errorMessage } from '../lib/errors.js';
import {
  childLabel,
  customLabelPrefix,
  parentLabel,
  relativeLabel,
  statusName,
  unionLabel,
  withoutOverriddenTitles,
} from '../lib/labels.js';
import { givesStepTitles, stepChildrenOf, stepParentsOf, stepTitleKey } from '../lib/step.js';
import { lifespan, mergeTrees, parentIdsOf, peopleById, siblingsOf } from '../lib/people.js';
import { useNotices } from '../notices.js';
import { AddRelativeDialog } from '../people/AddRelative.js';
import { canEditUnion, isAdmin } from '../people/permissions.js';
import { DeleteLabelDialog, LabelDialog } from '../people/LabelDialogs.js';
import { LinkPartnerChildrenDialog } from '../people/LinkChildren.js';
import { EditLinkDialog } from '../people/LinkDialogs.js';
import { useSetLineage } from '../people/lineage.js';
import { EditPersonDialog } from '../people/PersonDialogs.js';
import { useFamilyAround, usePersonDetail, useRefreshPeople } from '../people/queries.js';
import { DeletePersonDialog, DeleteUnionDialog, EditUnionDialog } from '../people/RelationshipDialogs.js';
import { ReplaceParentDialog } from '../people/ReplaceParent.js';
import { useMutation } from '@tanstack/react-query';
import { initials } from '../tree/family.js';
import { PhotosCard } from '../people/photos.js';
import { ProfilePhotoControl } from '../people/ProfilePhotoControl.js';

type Open =
  | { kind: 'edit' }
  | { kind: 'nameParent'; parent: Person }
  | { kind: 'replace' }
  | { kind: 'replaceParent'; parent: Person }
  | { kind: 'add' }
  | { kind: 'delete' }
  | { kind: 'editUnion'; union: UnionWithChildren }
  | { kind: 'deleteUnion'; union: UnionWithChildren }
  | { kind: 'linkChildren'; union: UnionWithChildren; partnerId: string; childId: string }
  | { kind: 'removeParent'; parent: Person }
  | { kind: 'editLink'; linkKind: LinkKind }
  | { kind: 'addLabel' }
  | { kind: 'editLabel'; entry: PersonLabel }
  | { kind: 'deleteLabel'; entry: PersonLabel }
  | null;

function PersonLink({ person, label }: { person: Person; label?: string | undefined }) {
  return (
    <Link to={`/people/${person.id}`}>
      {displayName(person)}
      {person.deceased ? ' †' : ''}
      {label ? <span className="muted"> · {label}</span> : null}
    </Link>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="profile-section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** "Adopted son, 1938" or "Son": what a parent's list calls a child. */
function childLabelText(link: ChildLink, child: Person): string {
  const label = childLabel(link, child.gender);
  return link.kind === 'adoptive' && link.link ? `${label}, ${formatYear(link.link)}` : label;
}

function reasonFor(me: AuthUser): string {
  return me.role === 'member' ? t('permission.memberOwnProfile') : t('permission.userReadOnly');
}

function RemoveParentDialog({ child, parent, onClose }: { child: Person; parent: Person; onClose: () => void }) {
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const remove = useMutation({ mutationFn: () => api.removeParent(child.id, parent.id) });
  return (
    <Dialog title={t('parents.removeTitle')} onClose={onClose}>
      <p>{t('parents.removeBody', { parent: displayName(parent), child: displayName(child) })}</p>
      {remove.isError ? (
        <div className="alert" role="alert">
          {errorMessage(remove.error)}
        </div>
      ) : null}
      <div className="actions">
        <ActionButton onClick={onClose}>{t('common.cancel')}</ActionButton>
        <ActionButton
          danger
          disabled={remove.isPending}
          onClick={() => {
            void remove
              .mutateAsync()
              .then(async () => {
                await refresh();
                notify('success', t('notice.parentRemoved'));
                onClose();
              })
              .catch(() => undefined);
          }}
        >
          {t('parents.removeSubmit')}
        </ActionButton>
      </div>
    </Dialog>
  );
}

function ProfileView({ detail, tree, me }: { detail: PersonDetail; tree: TreeResponse; me: AuthUser }) {
  const [open, setOpen] = useState<Open>(null);
  const { person, permissions } = detail;
  // The profile lists both families, so it also asks for the view this account is not following (when needed).
  const adoptedPerson = detail.parents.adoptive !== null;
  const otherView = me.lineageView === 'adoptive' ? 'birth' : 'adoptive';
  // Always asked: a parent's list of children includes the ones adopted away, who are only in the other view.
  const other = useFamilyAround(person.id, otherView);
  const bothTree = mergeTrees(tree, other.data);
  const people = peopleById(bothTree);
  const setLineage = useSetLineage();
  const navigate = useNavigate();
  const admin = isAdmin(me);
  const close = () => setOpen(null);
  const nameOf = (id: string) => {
    const found = people.get(id);
    return found ? displayName(found) : t('person.unknown');
  };

  // Adoptive family first, then the birth family; a person with only a birth set has just "Parents".
  const families = (['adoptive', 'birth'] as LinkKind[]).flatMap((kind) => {
    const set = detail.parents[kind];
    return set
      ? [
          {
            kind,
            set,
            parents: parentIdsOf(set, bothTree.unions)
              .map((id) => people.get(id))
              .filter((p): p is Person => p !== undefined),
          },
        ]
      : [];
  });
  const siblings = siblingsOf(tree, person.id);
  // Derived step titles; a custom label for the same pair replaces the derived one (on both profiles of the pair).
  const stepRows = withoutOverriddenTitles(
    [...stepParentsOf(tree, person.id), ...stepChildrenOf(detail)],
    detail.labels,
  );
  const customFor = new Set(detail.labels.map((entry) => entry.otherId));
  const withLinks = (links: ChildLink[]) =>
    links.flatMap((link) => {
      const child = people.get(link.id);
      return child ? [{ child, link }] : [];
    });
  const singleChildren = withLinks(detail.singleParentChildren);

  const blocked = reasonFor(me);
  const editReason = permissions.edit ? undefined : blocked;
  const addReason = admin || permissions.addChild ? undefined : blocked;

  return (
    <div className="stack">
      <section className="card">
        <div className="profile-head">
          <div className="profile-id">
            <div className="profile-avatar">
              <Avatar
                photoMediaId={person.photoMediaId}
                avatarId={person.avatarId}
                initials={person.isPlaceholder ? '?' : initials(person)}
                size="lg"
              />
              <ProfilePhotoControl person={person} canEdit={permissions.edit} />
            </div>
            <div>
              <h1>{displayName(person)}</h1>
              {person.isPlaceholder ? (
                <p className="muted">{t('person.placeholderNote')}</p>
              ) : (
                <>
                  <div className="muted">{lifespan(person)}</div>
                  <div className="pills">
                    <span className={`pill ${person.deceased ? 'gray' : 'ok'}`}>
                      {person.deceased ? t('person.deceased') : t('person.living')}
                    </span>
                    {me.personId === person.id ? <span className="pill">{t('person.you')}</span> : null}
                  </div>
                </>
              )}
            </div>
          </div>
          <div className="actions wrap">
            <ActionButton disabledReason={editReason} onClick={() => setOpen({ kind: 'edit' })}>
              {person.isPlaceholder ? t('person.addDetails') : t('profile.edit')}
            </ActionButton>
            {admin && person.isPlaceholder ? (
              <ActionButton onClick={() => setOpen({ kind: 'replace' })}>{t('replaceParent.action')}</ActionButton>
            ) : null}
            {person.isPlaceholder ? null : (
              <ActionButton disabledReason={addReason} onClick={() => setOpen({ kind: 'add' })}>
                {t('profile.addRelative')}
              </ActionButton>
            )}
            {permissions.delete ? (
              <ActionButton danger onClick={() => setOpen({ kind: 'delete' })}>
                {t('profile.delete')}
              </ActionButton>
            ) : null}
          </div>
        </div>
        <h2 className="sr-only">{t('profile.facts')}</h2>
        {person.isPlaceholder ? null : (
          <dl className="facts">
            {person.namePrefix ? (
              <>
                <dt>{t('person.namePrefixFact')}</dt>
                <dd>{person.namePrefix}</dd>
              </>
            ) : null}
            <dt>{t('person.givenNameFact')}</dt>
            <dd>{person.givenName}</dd>
            {person.nickname ? (
              <>
                <dt>{t('person.nicknameFact')}</dt>
                <dd>{person.nickname}</dd>
              </>
            ) : null}
            <dt>{t('person.birthSurname')}</dt>
            <dd>{person.surname}</dd>
            {person.secondSurname ? (
              <>
                <dt>{t('person.secondSurname')}</dt>
                <dd>{person.secondSurname}</dd>
              </>
            ) : null}
            {person.marriedSurname ? (
              <>
                <dt>{t('person.marriedSurname')}</dt>
                <dd>{person.marriedSurname}</dd>
              </>
            ) : null}
            {person.nameSuffix ? (
              <>
                <dt>{t('person.nameSuffixFact')}</dt>
                <dd>{person.nameSuffix}</dd>
              </>
            ) : null}
            <dt>{t('person.born')}</dt>
            <dd>{formatDate(person.birth) || t('person.notRecorded')}</dd>
            <dt>{person.deceased ? t('person.died') : t('person.status')}</dt>
            <dd>{person.deceased ? formatDate(person.death) || t('person.notRecorded') : t('person.living')}</dd>
            <dt>{t('person.gender')}</dt>
            <dd>{person.gender ? t(`person.gender.${person.gender}`) : t('person.gender.unknown')}</dd>
            <dt>{t('person.account')}</dt>
            <dd>{detail.hasAccount ? t('person.accountLinked') : t('person.accountNone')}</dd>
          </dl>
        )}
      </section>

      {person.isPlaceholder ? null : <PhotosCard person={person} canEdit={permissions.edit} />}

      {adoptedPerson ? (
        <section className="notice info adoption-banner" aria-label={t('profile.family.adoptive')}>
          <p>{t(`adoption.banner.${me.lineageView}`, { name: person.givenName })}</p>
          <p className="muted">{t('adoption.bannerNote')}</p>
          <ActionButton small disabled={setLineage.isPending} onClick={() => setLineage.mutate(otherView)}>
            {setLineage.isPending ? t('adoption.switching') : t(`adoption.switch.${otherView}`)}
          </ActionButton>
        </section>
      ) : null}

      <Section title={t('profile.parents')}>
        {families.length === 0 ? <p className="muted">{t('profile.noParents')}</p> : null}
        {families.map(({ kind, set, parents }) => (
          <div key={kind} className="family-block">
            {adoptedPerson ? <h3>{t(`profile.family.${kind}`)}</h3> : null}
            <ul className="plain">
              {parents.map((parent) => (
                <li key={parent.id}>
                  <PersonLink person={parent} label={parentLabel(kind, adoptedPerson, parent.gender)} />{' '}
                  {admin && parent.isPlaceholder ? (
                    <>
                      <ActionButton small onClick={() => setOpen({ kind: 'nameParent', parent })}>
                        {t('person.addDetails')}
                      </ActionButton>{' '}
                      <ActionButton
                        small
                        aria-label={t('replaceParent.actionLabel', { name: displayName(parent) })}
                        onClick={() => setOpen({ kind: 'replaceParent', parent })}
                      >
                        {t('replaceParent.action')}
                      </ActionButton>
                    </>
                  ) : null}{' '}
                  {admin ? (
                    <ActionButton small onClick={() => setOpen({ kind: 'removeParent', parent })}>
                      {t('parents.remove', { name: displayName(parent) })}
                    </ActionButton>
                  ) : null}
                </li>
              ))}
            </ul>
            {kind === 'adoptive' || set.link ? (
              <p className="muted">
                {set.link ? `${t(`link.shown.${kind}`, { date: formatDate(set.link) })} ` : ''}
                {admin ? (
                  <ActionButton small onClick={() => setOpen({ kind: 'editLink', linkKind: kind })}>
                    {t('link.edit')}
                  </ActionButton>
                ) : null}
              </p>
            ) : null}
          </div>
        ))}
        {adoptedPerson && !detail.parents.birth ? (
          <div className="family-block">
            <h3>{t('profile.family.birth')}</h3>
            <p className="muted">{t('profile.family.notRecorded')}</p>
          </div>
        ) : null}
      </Section>

      <Section title={t('profile.partners')}>
        {detail.unions.length === 0 ? <p className="muted">{t('profile.noPartners')}</p> : null}
        <div className="stack">
          {detail.unions.map((union) => {
            const partnerId = union.partnerIds.find((id) => id !== person.id) ?? union.partnerIds[0];
            const partner = people.get(partnerId);
            const canEdit = canEditUnion(me, union);
            const children = withLinks(union.children);
            const otherChildren = detail.partnerChildren.filter((entry) => entry.partnerId === partnerId);
            return (
              <article
                key={union.id}
                className="card inner"
                aria-label={t('union.cardLabel', { name: nameOf(partnerId) })}
              >
                <div className="profile-head">
                  <div>
                    <h3>
                      {unionLabel(union.status, partner?.gender ?? null, partner?.deceased ?? false)}:{' '}
                      {partner ? <PersonLink person={partner} /> : t('person.unknown')}
                    </h3>
                  </div>
                  <span className="pill">{statusName(union.status)}</span>
                </div>
                <dl className="facts">
                  <dt>{t('union.start')}</dt>
                  <dd>{formatDate(union.start) || t('person.notRecorded')}</dd>
                  {union.end ? (
                    <>
                      <dt>{t(`union.end.${union.status as 'divorced' | 'separated' | 'annulment'}`)}</dt>
                      <dd>{formatDate(union.end)}</dd>
                    </>
                  ) : null}
                  <dt>{t('union.childrenTogether')}</dt>
                  <dd>
                    {children.length ? (
                      <ul className="plain">
                        {children.map(({ child, link }) => (
                          <li key={child.id}>
                            <PersonLink person={child} label={childLabelText(link, child)} />
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="muted">{t('union.noChildren')}</span>
                    )}
                  </dd>
                  {otherChildren.length > 0 ? (
                    <>
                      <dt>{t('union.partnerChildren', { name: partner?.givenName ?? t('person.unknown') })}</dt>
                      <dd>
                        <ul className="plain">
                          {otherChildren.map((entry) => {
                            const withText = entry.otherParent
                              ? t('union.childWith', { name: displayName(entry.otherParent) })
                              : t('union.childOtherNotOnTree');
                            // "your stepson" only for a Married or Widowed relationship, and not where a custom label
                            // already names this pair. The child is listed either way.
                            const step =
                              givesStepTitles(union.status) && !customFor.has(entry.child.id)
                                ? `, ${t('union.childStep', { title: t(stepTitleKey('stepchild', entry.child.gender)).toLowerCase() })}`
                                : '';
                            return (
                              <li key={entry.child.id}>
                                <PersonLink person={entry.child} />
                                <span className="muted">
                                  {' '}
                                  · {withText}
                                  {step}
                                </span>
                                {/* The repair (ADR 0039): a child of the partner alone may be this person's too. Admins only. */}
                                {admin && !entry.otherParent && !person.isPlaceholder ? (
                                  <>
                                    {' '}
                                    <ActionButton
                                      small
                                      aria-label={t('linkChildren.alsoChildLabel', {
                                        child: displayName(entry.child),
                                        name: displayName(person),
                                      })}
                                      onClick={() =>
                                        setOpen({ kind: 'linkChildren', union, partnerId, childId: entry.child.id })
                                      }
                                    >
                                      {t('linkChildren.alsoChild', { name: person.givenName })}
                                    </ActionButton>
                                  </>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      </dd>
                    </>
                  ) : null}
                </dl>
                <div className="actions wrap">
                  <ActionButton
                    small
                    disabledReason={canEdit ? undefined : blocked}
                    onClick={() => setOpen({ kind: 'editUnion', union })}
                  >
                    {t('union.edit')}
                  </ActionButton>
                  {admin ? (
                    <ActionButton small danger onClick={() => setOpen({ kind: 'deleteUnion', union })}>
                      {t('union.delete')}
                    </ActionButton>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      </Section>

      {singleChildren.length > 0 ? (
        <Section title={t('profile.singleParentChildren')}>
          <p className="muted">{t('profile.singleParentHelp')}</p>
          <ul className="plain">
            {singleChildren.map(({ child, link }) => (
              <li key={child.id}>
                <PersonLink person={child} label={childLabelText(link, child)} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <Section title={t('profile.siblings')}>
        {siblings.full.length + siblings.half.length === 0 ? <p className="muted">{t('profile.noSiblings')}</p> : null}
        {siblings.full.length > 0 ? (
          <ul className="plain" aria-label={t('profile.fullSiblings')}>
            {siblings.full.map((sibling) => (
              <li key={sibling.id}>
                <PersonLink person={sibling} label={relativeLabel('sibling', sibling.gender)} />
              </li>
            ))}
          </ul>
        ) : null}
        {siblings.half.length > 0 ? (
          <>
            <h3>{t('profile.halfSiblings')}</h3>
            <ul className="plain" aria-label={t('profile.halfSiblings')}>
              {siblings.half.map((sibling) => (
                <li key={sibling.id}>
                  <PersonLink person={sibling} label={relativeLabel('halfSibling', sibling.gender)} />
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Section>

      {stepRows.length > 0 ? (
        <Section title={t('profile.stepRelatives')}>
          <p className="muted">{t('profile.stepHelp')}</p>
          <ul className="plain" aria-label={t('profile.stepRelatives')}>
            {stepRows.map((row) => (
              <li key={`${row.kind}-${row.otherId}`}>
                <PersonLink person={row.person} label={t(stepTitleKey(row.kind, row.person.gender))} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {admin || detail.labels.length > 0 ? (
        <Section title={t('label.section')}>
          <p className="muted">{t('label.sectionHelp')}</p>
          {detail.labels.length === 0 ? <p className="muted">{t('label.none')}</p> : null}
          <ul className="plain" aria-label={t('label.section')}>
            {detail.labels.map((entry) => (
              <li key={entry.id}>
                <span>{customLabelPrefix(entry)} </span>
                <PersonLink person={entry.other} />
                <span className="pill gray">{t('label.custom')}</span>
                {admin ? (
                  <>
                    {' '}
                    <ActionButton small onClick={() => setOpen({ kind: 'editLabel', entry })}>
                      {t('label.edit')}
                    </ActionButton>{' '}
                    <ActionButton small danger onClick={() => setOpen({ kind: 'deleteLabel', entry })}>
                      {t('label.delete')}
                    </ActionButton>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
          {admin ? (
            <div className="actions">
              <ActionButton small onClick={() => setOpen({ kind: 'addLabel' })}>
                {t('label.add')}
              </ActionButton>
            </div>
          ) : null}
        </Section>
      ) : null}

      {open?.kind === 'linkChildren' ? (
        <LinkPartnerChildrenDialog
          unionId={open.union.id}
          partnerId={open.partnerId}
          person={person}
          childId={open.childId}
          onClose={close}
        />
      ) : null}
      {open?.kind === 'addLabel' ? <LabelDialog person={person} onClose={close} /> : null}
      {open?.kind === 'editLabel' ? <LabelDialog person={person} existing={open.entry} onClose={close} /> : null}
      {open?.kind === 'deleteLabel' ? <DeleteLabelDialog person={person} entry={open.entry} onClose={close} /> : null}
      {open?.kind === 'edit' ? <EditPersonDialog person={person} onClose={close} /> : null}
      {open?.kind === 'nameParent' ? <EditPersonDialog person={open.parent} onClose={close} /> : null}
      {open?.kind === 'replace' ? (
        <ReplaceParentDialog
          placeholder={person}
          onClose={close}
          onReplaced={(real) => void navigate(`/people/${real.id}`)}
        />
      ) : null}
      {open?.kind === 'replaceParent' ? <ReplaceParentDialog placeholder={open.parent} onClose={close} /> : null}
      {open?.kind === 'add' ? <AddRelativeDialog detail={detail} tree={bothTree} me={me} onClose={close} /> : null}
      {open?.kind === 'editLink' ? (
        <EditLinkDialog
          child={person}
          kind={open.linkKind}
          parentNames={parentIdsOf(detail.parents[open.linkKind], bothTree.unions).map(nameOf).join(' & ')}
          current={detail.parents[open.linkKind]?.link ?? null}
          onClose={close}
        />
      ) : null}
      {open?.kind === 'delete' ? <DeletePersonDialog person={person} onClose={close} /> : null}
      {open?.kind === 'editUnion' ? (
        <EditUnionDialog
          union={open.union}
          names={[nameOf(open.union.partnerIds[0]), nameOf(open.union.partnerIds[1])]}
          partners={open.union.partnerIds.map((id) => people.get(id))}
          onClose={close}
        />
      ) : null}
      {open?.kind === 'deleteUnion' ? (
        <DeleteUnionDialog
          union={open.union}
          names={[nameOf(open.union.partnerIds[0]), nameOf(open.union.partnerIds[1])]}
          onClose={close}
        />
      ) : null}
      {open?.kind === 'removeParent' ? (
        <RemoveParentDialog child={person} parent={open.parent} onClose={close} />
      ) : null}
    </div>
  );
}

export function ProfilePage() {
  const { id } = useParams();
  const me = useSession(false).data?.user;
  const detail = usePersonDetail(id);
  const around = useFamilyAround(id);
  if (!me) return null;
  if (detail.isPending || around.isPending) return <Loading />;
  if (detail.isError || around.isError) {
    const error = detail.error ?? around.error;
    return (
      <div className="stack">
        <ErrorState error={error} onRetry={() => void (detail.isError ? detail.refetch() : around.refetch())} />
        <p>
          <Link to="/people">{t('profile.backToPeople')}</Link>
        </p>
      </div>
    );
  }
  return <ProfileView key={detail.data.person.id} detail={detail.data} tree={around.data} me={me} />;
}

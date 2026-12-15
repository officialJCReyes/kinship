// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one way to set a person's profile photo from their avatar (step 41): the camera button in the avatar's corner opens a menu
// with "Upload a new photo" (the same upload as the Photos card, then made the profile photo) and "Choose a photo" (a picker of
// the photos that already show this person, or of every family photo: picking one they are not in yet tags them first, step 58a). Used wherever a large avatar is shown for a person who can be edited: the
// profile header and the tree's person panel. The Photos card keeps its own Upload, and the viewer keeps "Set as profile photo".
// "Remove profile photo" (backlog 8) only unsets the profile photo: the picture stays in the person's photos and on Media.
// "Adjust crop" and "Use the automatic crop" (step 58c) open the crop dialog or drop the saved crop; any new profile photo opens
// the crop dialog by itself, with the automatic crop filled in.
import type { MediaListItem, Person } from '@kinship/shared';
import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import * as api from '../api.js';
import { ActionButton } from '../components/ActionButton.js';
import { Dialog } from '../components/Dialog.js';
import { PhotoButton } from '../components/PhotoButton.js';
import { RowMenu } from '../components/RowMenu.js';
import { Loading } from '../components/States.js';
import { t } from '../i18n.js';
import { displayName } from '../lib/names.js';
import { photoErrorMessage, photoUrl } from '../lib/photos.js';
import { useNotices } from '../notices.js';
import { useOpenCrop, useResetCrop } from './crop.js';
import { PhotoError, TakenOnDialog, useFilePicker, usePhotoUpload } from './photos.js';
import { peopleKey, useRefreshPeople } from './queries.js';

/**
 * The photos that show one person, newest first, a page at a time (GET /api/media?person=). The same cache entry as the Media
 * page filtered on that person. Asked for only once `enabled` (the menu was opened), never up front.
 */
export function usePersonMedia(personId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [...peopleKey, 'media', personId],
    queryFn: ({ signal, pageParam }) => api.fetchMedia({ person: personId, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled,
  });
}

/** Every photo of the family, newest first: the same cache entry as the unfiltered Media page. Asked for only once `enabled`. */
export function useFamilyMedia(enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [...peopleKey, 'media', 'all'],
    queryFn: ({ signal, pageParam }) => api.fetchMedia({ person: null, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled,
  });
}

/**
 * The camera button and its menu. Shown only when `canEdit` (the person's own permissions.edit from the API: admins, and a Member
 * for their own person and the people in their line; never a User) and never on a placeholder. After a change every people query is
 * refreshed, so the avatar on the profile, the panel, the chart's card and the lists all show the new photo.
 */
export function ProfilePhotoControl({ person, canEdit }: { person: Person; canEdit: boolean }) {
  const [opened, setOpened] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const photos = usePersonMedia(person.id, opened || choosing);
  const family = useFamilyMedia(opened || choosing);
  const upload = usePhotoUpload(person, { asProfile: true });
  const openCrop = useOpenCrop();
  const name = displayName(person);
  const resetCrop = useResetCrop(person.id, name);
  const label = t(person.photoMediaId ? 'photo.avatar.change' : 'photo.avatar.add');
  const picker = useFilePicker(label, upload.pick);
  if (!canEdit || person.isPlaceholder) return null;

  // Greyed out only when the family has no photo at all: any family photo can be chosen (step 58a).
  const familyCount = family.data?.pages[0]?.items.length ?? 0;
  const failed = photos.isError ? photos.error : family.isError ? family.error : null;
  const chooseReason = failed
    ? photoErrorMessage(failed)
    : !photos.isSuccess || !family.isSuccess
      ? t('photo.menu.chooseLoading')
      : familyCount === 0
        ? t('photo.menu.chooseNone')
        : undefined;

  return (
    <>
      <span className="avatar-corner">
        <RowMenu
          id={`photo-${person.id}`}
          label={label}
          disabled={upload.pending}
          onOpen={() => setOpened(true)}
          trigger={(props) => <PhotoButton {...props} />}
          items={[
            { key: 'upload', label: t('photo.menu.upload'), onSelect: picker.open },
            {
              key: 'choose',
              label: t('photo.menu.choose'),
              onSelect: () => setChoosing(true),
              disabledReason: chooseReason,
            },
            ...(person.photoMediaId
              ? [
                  {
                    key: 'crop',
                    label: t('photo.menu.adjustCrop'),
                    onSelect: () => openCrop({ personId: person.id, name }),
                  },
                  ...(person.avatarId
                    ? [
                        {
                          key: 'reset-crop',
                          label: t('photo.menu.resetCrop'),
                          onSelect: resetCrop.run,
                          disabledReason: resetCrop.pending ? t('common.saving') : undefined,
                        },
                      ]
                    : []),
                  { key: 'remove', label: t('photo.menu.removeProfile'), onSelect: () => setRemoving(true) },
                ]
              : []),
          ]}
        />
        {picker.input}
      </span>
      <PhotoError message={upload.problem} />
      {upload.uploaded ? (
        <TakenOnDialog
          uploaded={upload.uploaded}
          onClose={() => {
            upload.clearUploaded();
            // A new profile photo: its crop next, with the automatic one filled in (step 58c).
            openCrop({ personId: person.id, name, fresh: true });
          }}
        />
      ) : null}
      {choosing ? (
        <ChoosePhotoDialog person={person} photos={photos} family={family} onClose={() => setChoosing(false)} />
      ) : null}
      {removing ? <RemoveProfilePhotoDialog person={person} onClose={() => setRemoving(false)} /> : null}
    </>
  );
}

/**
 * A grid of photos (their small variants); picking one makes it the profile photo. Two views: the photos that show this person
 * (first, when there are any) and every family photo. A family photo they are not in yet is tagged first (POST
 * /api/media/:id/people), then set; both follow the person's rule, which the camera button already required.
 */
function ChoosePhotoDialog({
  person,
  photos,
  family,
  onClose,
}: {
  person: Person;
  photos: ReturnType<typeof usePersonMedia>;
  family: ReturnType<typeof useFamilyMedia>;
  onClose: () => void;
}) {
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const openCrop = useOpenCrop();
  const name = displayName(person);
  const own: MediaListItem[] = photos.data?.pages.flatMap((page) => page.items) ?? [];
  const [view, setView] = useState<'own' | 'family'>(own.length > 0 ? 'own' : 'family');
  const source = view === 'own' ? photos : family;
  const items: MediaListItem[] = source.data?.pages.flatMap((page) => page.items) ?? [];
  const choose = useMutation({
    mutationFn: async (item: MediaListItem) => {
      if (!item.people.includes(person.id)) await api.tagPhoto(item.id, person.id);
      await api.updatePerson(person.id, { photoMediaId: item.id });
    },
  });
  const pick = (item: MediaListItem) => {
    if (item.id === person.photoMediaId) {
      onClose();
      return;
    }
    choose.mutate(item, {
      onSuccess: async () => {
        await refresh();
        notify('success', t('photo.notice.profileSet'));
        onClose();
        openCrop({ personId: person.id, name, fresh: true });
      },
    });
  };
  const listLabel = t(view === 'own' ? 'photo.choose.own' : 'photo.choose.family', { name });
  return (
    <Dialog title={t('photo.choose.title', { name })} onClose={onClose}>
      <fieldset className="choice">
        <legend>{t('photo.choose.view')}</legend>
        {(['own', 'family'] as const).map((option) => (
          <label key={option}>
            <input
              type="radio"
              name={`choose-view-${person.id}`}
              value={option}
              checked={view === option}
              onChange={() => setView(option)}
            />{' '}
            {t(option === 'own' ? 'photo.choose.own' : 'photo.choose.family', { name })}
          </label>
        ))}
      </fieldset>
      <p className="muted">{t(view === 'own' ? 'photo.choose.help' : 'photo.choose.familyHelp', { name })}</p>
      {source.isPending ? <Loading /> : null}
      <PhotoError message={source.isError ? photoErrorMessage(source.error) : null} />
      {source.isSuccess && items.length === 0 ? (
        <p className="muted">{t(view === 'own' ? 'photo.choose.ownEmpty' : 'photo.choose.familyEmpty', { name })}</p>
      ) : null}
      {items.length > 0 ? (
        <ul className="photo-grid choose-grid" aria-label={listLabel}>
          {items.map((item, index) => {
            const current = item.id === person.photoMediaId;
            const tagged = item.people.includes(person.id);
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={`photo-tile${current ? ' is-profile' : ''}`}
                  aria-label={t(
                    current ? 'photo.choose.current' : tagged ? 'photo.choose.tile' : 'photo.choose.tileTag',
                    { n: index + 1, name },
                  )}
                  aria-current={current ? 'true' : undefined}
                  disabled={choose.isPending}
                  onClick={() => pick(item)}
                >
                  <img src={photoUrl(item.id, 'avatar')} alt="" loading="lazy" decoding="async" />
                  {current ? (
                    <span className="photo-badge" aria-hidden="true">
                      {t('photo.choose.currentMark')}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {source.hasNextPage ? (
        <button
          className="button"
          type="button"
          disabled={source.isFetchingNextPage}
          onClick={() => void source.fetchNextPage()}
        >
          {source.isFetchingNextPage ? t('common.loading') : t('media.loadMore')}
        </button>
      ) : null}
      <PhotoError message={choose.isError ? photoErrorMessage(choose.error) : null} />
      <div className="actions">
        <ActionButton onClick={onClose}>{t('common.cancel')}</ActionButton>
      </div>
    </Dialog>
  );
}

/** Asks first, then unsets the profile photo (PATCH {photoMediaId: null}). Nothing is deleted or unlinked. */
function RemoveProfilePhotoDialog({ person, onClose }: { person: Person; onClose: () => void }) {
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const name = displayName(person);
  const remove = useMutation({ mutationFn: () => api.updatePerson(person.id, { photoMediaId: null }) });
  return (
    <Dialog title={t('photo.removeProfile.title', { name })} onClose={onClose}>
      <p>{t('photo.removeProfile.body', { name })}</p>
      <PhotoError message={remove.isError ? photoErrorMessage(remove.error) : null} />
      <div className="actions">
        <ActionButton onClick={onClose}>{t('common.cancel')}</ActionButton>
        <ActionButton
          primary
          disabled={remove.isPending}
          onClick={() =>
            remove.mutate(undefined, {
              onSuccess: async () => {
                await refresh();
                notify('success', t('photo.notice.profileRemoved'));
                onClose();
              },
            })
          }
        >
          {t('photo.removeProfile.confirm')}
        </ActionButton>
      </div>
    </Dialog>
  );
}

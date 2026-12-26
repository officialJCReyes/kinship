// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Photos on a profile (ADR 0034): the Photos card, the viewer (date taken, set as profile photo, remove, delete), the choice of a
// file. The camera on the avatar is ProfilePhotoControl.tsx, which uses the same upload. Every file goes to the API, which decides what it is and strips what it carries.
import type { MediaInfo, Person, PhotoUploadResponse, RelPerson } from '@kinship/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { ChangeEvent, FormEvent } from 'react';
import * as api from '../api.js';
import { useSession } from '../auth.js';
import { ActionButton } from '../components/ActionButton.js';
import { Dialog } from '../components/Dialog.js';
import { PersonPicker } from '../components/PersonPicker.js';
import { t } from '../i18n.js';
import { formatDate, isValidDateText } from '../lib/dates.js';
import { displayName } from '../lib/names.js';
import { checkPhotoFile, PHOTO_ACCEPT, photoErrorMessage, photoUrl } from '../lib/photos.js';
import { useNotices } from '../notices.js';
import { useOpenCrop } from './crop.js';
import type { CropTarget } from './crop.js';
import { PhotoActions } from './PhotoActions.js';
import { KeepLocationField, PhotoLocationLine, useRemoveLocation } from './photoLocation.js';
import { peopleKey, useRefreshPeople } from './queries.js';

export function usePersonPhotos(personId: string) {
  return useQuery({
    queryKey: [...peopleKey, 'photos', personId],
    queryFn: ({ signal }) => api.fetchPersonPhotos(personId, signal),
  });
}

export function PhotoError({ message }: { message: string | null }) {
  return message ? (
    <div className="alert" role="alert">
      {message}
    </div>
  ) : null;
}

/** What was just uploaded, and to whom, waiting for its date taken and its location to be confirmed. */
interface Uploaded extends PhotoUploadResponse {
  person: Person;
}

/**
 * Choosing and uploading a photo. `pick` checks the file in the browser first (type and size, so a wrong choice never leaves the
 * machine), sends it, optionally makes it the profile photo, and hands back the new photo so its date taken can be asked.
 */
export function usePhotoUpload(person: Person, { asProfile }: { asProfile: boolean }) {
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const [problem, setProblem] = useState<string | null>(null);
  const [uploaded, setUploaded] = useState<Uploaded | null>(null);
  const upload = useMutation({
    mutationFn: async (file: File): Promise<Uploaded> => {
      const result = await api.uploadPhoto(person.id, file);
      if (asProfile) await api.updatePerson(person.id, { photoMediaId: result.photo.id });
      return { ...result, person };
    },
  });
  const pick = (file: File | undefined) => {
    setProblem(null);
    if (!file) return;
    const early = checkPhotoFile(file);
    if (early) {
      setProblem(t(early));
      return;
    }
    upload.mutate(file, {
      onSuccess: async (result) => {
        await refresh();
        notify('success', t(asProfile ? 'photo.notice.profileSet' : 'photo.notice.added'));
        setUploaded(result);
      },
      onError: (error) => setProblem(photoErrorMessage(error)),
    });
  };
  return { pick, pending: upload.isPending, problem, uploaded, clearUploaded: () => setUploaded(null) };
}

/**
 * A hidden file input that a button opens, so a keyboard, a screen reader and a touch screen can all choose a file. `open` opens
 * the browser's file chooser; `input` must be rendered next to the button.
 */
export function useFilePicker(label: string, onFile: (file: File | undefined) => void) {
  const ref = useRef<HTMLInputElement>(null);
  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    onFile(event.target.files?.[0]);
    // The same file can be chosen again after a failure.
    event.target.value = '';
  };
  const input = (
    <input
      ref={ref}
      type="file"
      accept={PHOTO_ACCEPT}
      aria-label={label}
      className="sr-only"
      tabIndex={-1}
      onChange={onChange}
    />
  );
  return { open: () => ref.current?.click(), input };
}

/** A text button that chooses a file (the Photos card's Upload). */
function FilePicker({
  label,
  busy,
  onFile,
  children,
}: {
  label: string;
  busy: boolean;
  onFile: (file: File | undefined) => void;
  children: React.ReactNode;
}) {
  const { open, input } = useFilePicker(label, onFile);
  return (
    <>
      <button type="button" className="button" disabled={busy} onClick={open}>
        {children}
      </button>
      {input}
    </>
  );
}

/** The date taken field: a year, a month or a day as typed (it is not a birth date, so there is no "about" or "before"). */
function TakenOnField({
  value,
  onChange,
  invalid,
  suggested,
}: {
  value: string;
  onChange: (text: string) => void;
  invalid: boolean;
  suggested: string | null;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="field">
      <label htmlFor={id}>{t('photo.takenOn')}</label>
      <input
        id={id}
        inputMode="numeric"
        autoComplete="off"
        placeholder={t('date.placeholder')}
        value={value}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={hintId}
        onChange={(event) => onChange(event.target.value)}
      />
      <div id={hintId} className={invalid ? 'error' : 'muted small'} role={invalid ? 'alert' : undefined}>
        {invalid ? t('photo.takenOn.invalid') : t('photo.takenOn.hint')}
      </div>
      {suggested ? (
        <div className="muted small">
          {t('photo.takenOn.suggested', { date: formatDate({ value: suggested, precision: 'exactly' }) })}
        </div>
      ) : null}
    </div>
  );
}

function useSaveTakenOn(photo: MediaInfo) {
  const refresh = useRefreshPeople();
  return useMutation({
    mutationFn: (takenOn: string | null) => api.updateMedia(photo.id, { takenOn }),
    onSuccess: () => refresh(),
  });
}

/**
 * Right after an upload: the photo is saved; this asks for the date taken, with what the picture itself said filled in, and, when
 * the picture says where it was taken, whether to keep that (step 59, off until ticked).
 */
export function TakenOnDialog({ uploaded, onClose }: { uploaded: Uploaded; onClose: () => void }) {
  const { photo, person, suggestedTakenOn, suggestedLocation, locationWithheld } = uploaded;
  const name = displayName(person);
  const [text, setText] = useState(suggestedTakenOn ?? '');
  const [submitted, setSubmitted] = useState(false);
  const [location, setLocation] = useState({ keep: false, exact: false });
  const refresh = useRefreshPeople();
  const save = useMutation({
    mutationFn: async (takenOn: string | null) => {
      await api.updateMedia(photo.id, { takenOn });
      if (suggestedLocation && location.keep)
        await api.savePhotoLocation(photo.id, { ...suggestedLocation, exact: location.exact });
    },
    onSuccess: () => refresh(),
  });
  const typed = text.trim();
  const invalid = typed !== '' && !isValidDateText(typed);
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (invalid) return;
    save.mutate(typed === '' ? null : typed, { onSuccess: onClose });
  };
  return (
    <Dialog title={t('photo.added.title')} onClose={onClose}>
      <form onSubmit={onSubmit} noValidate>
        <img className="photo-full" src={photoUrl(photo.id, 'full')} alt="" />
        <p>{t('photo.added.body')}</p>
        <TakenOnField value={text} onChange={setText} invalid={invalid && submitted} suggested={suggestedTakenOn} />
        {suggestedLocation ? (
          <KeepLocationField
            place={suggestedLocation}
            livingName={person.deceased ? null : name}
            value={location}
            onChange={setLocation}
          />
        ) : null}
        {locationWithheld ? <p className="muted small">{t('photo.location.withheld', { name })}</p> : null}
        <PhotoError message={save.isError ? photoErrorMessage(save.error) : null} />
        <div className="actions">
          <ActionButton onClick={onClose}>
            {t(suggestedLocation ? 'photo.added.skip' : 'photo.takenOn.skip')}
          </ActionButton>
          <button className="button primary" type="submit" disabled={save.isPending}>
            {save.isPending ? t('common.saving') : t(suggestedLocation ? 'common.save' : 'photo.takenOn.save')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

type Confirm = 'remove' | 'delete' | 'location' | null;

/**
 * Tag someone in this photo (step 58a), or make it their profile photo (tag first when they are not in it yet). The picker offers
 * only the people this account may change, as the API answers it; the API checks again (403 otherwise).
 */
function TagPersonDialog({
  photo,
  asProfile,
  onBack,
  onDone,
}: {
  photo: MediaInfo;
  asProfile: boolean;
  onBack: () => void;
  onDone: (notice: string, crop?: CropTarget) => Promise<void>;
}) {
  const [chosen, setChosen] = useState<Person | null>(null);
  const tag = useMutation({
    mutationFn: async (person: Person) => {
      if (!photo.people.includes(person.id)) await api.tagPhoto(photo.id, person.id);
      if (asProfile) await api.updatePerson(person.id, { photoMediaId: photo.id });
    },
  });
  const title = t(asProfile ? 'photo.tag.profileTitle' : 'photo.tag.title');
  return (
    <Dialog title={title} onClose={onBack}>
      <form
        className="stack"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!chosen) return;
          const name = displayName(chosen);
          tag.mutate(chosen, {
            onSuccess: () =>
              void onDone(
                asProfile ? t('photo.notice.profileSetFor', { name }) : t('photo.notice.tagged', { name }),
                asProfile ? { personId: chosen.id, name, fresh: true } : undefined,
              ),
          });
        }}
      >
        <img className="photo-tag-thumb" src={photoUrl(photo.id, 'avatar')} alt="" />
        <p className="muted">{t(asProfile ? 'photo.tag.profileHelp' : 'photo.tag.help')}</p>
        <PersonPicker
          label={t('photo.tag.person')}
          value={chosen}
          onChange={setChosen}
          editableOnly
          {...(asProfile ? {} : { excludeIds: photo.people })}
        />
        <PhotoError message={tag.isError ? photoErrorMessage(tag.error) : null} />
        <div className="actions">
          <ActionButton onClick={onBack}>{t('common.cancel')}</ActionButton>
          <button className="button primary" type="submit" disabled={!chosen || tag.isPending}>
            {tag.isPending ? t('common.saving') : t(asProfile ? 'photo.tag.profileSubmit' : 'photo.tag.submit')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * One photo, full size, with what can be done to it. `person` is the person the actions are about (set as their profile photo,
 * remove it from them); without one (a photo of several people, opened from the Media page) only the date and Delete are offered.
 * `shows` names everyone in it, when the caller knows.
 */
export function PhotoDialog({
  photo,
  person,
  isProfile,
  canEditPerson,
  shows,
  onClose,
}: {
  photo: MediaInfo;
  person: RelPerson | null;
  isProfile: boolean;
  canEditPerson: boolean;
  shows?: RelPerson[];
  onClose: () => void;
}) {
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const me = useSession(false).data?.user;
  const openCrop = useOpenCrop();
  // Admins and Members may tag the people they may change; a User never (the picker would be empty).
  const mayTag = me !== undefined && me.role !== 'user';
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [tagging, setTagging] = useState<'tag' | 'profile' | null>(null);
  const [text, setText] = useState(photo.takenOn ?? '');
  const [editing, setEditing] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const save = useSaveTakenOn(photo);
  const name = person ? displayName(person) : '';
  const typed = text.trim();
  const invalid = typed !== '' && !isValidDateText(typed);

  const setProfile = useMutation({
    mutationFn: () => api.updatePerson(person?.id ?? '', { photoMediaId: photo.id }),
  });
  const remove = useMutation({ mutationFn: () => api.removePhotoFromPerson(person?.id ?? '', photo.id) });
  const destroy = useMutation({ mutationFn: () => api.deleteMedia(photo.id) });
  const forget = useRemoveLocation(photo.id);
  const failure = [setProfile, remove, destroy, save].find((m) => m.isError)?.error;

  const done = async (notice: string, crop?: CropTarget) => {
    await refresh();
    notify('success', notice);
    onClose();
    // A new profile photo: its crop next, with the automatic one filled in (step 58c).
    if (crop) openCrop(crop);
  };

  if (tagging) {
    return (
      <TagPersonDialog photo={photo} asProfile={tagging === 'profile'} onBack={() => setTagging(null)} onDone={done} />
    );
  }

  if (confirm === 'location') {
    return (
      <Dialog title={t('photo.location.remove.title')} onClose={onClose}>
        <p>{t('photo.location.remove.body')}</p>
        <PhotoError message={forget.isError ? photoErrorMessage(forget.error) : null} />
        <div className="actions">
          <ActionButton onClick={() => setConfirm(null)}>{t('common.cancel')}</ActionButton>
          <ActionButton
            danger
            disabled={forget.isPending}
            onClick={() =>
              forget.mutate(undefined, {
                onSuccess: () => {
                  notify('success', t('photo.location.removed'));
                  setConfirm(null);
                },
              })
            }
          >
            {t('photo.location.remove.submit')}
          </ActionButton>
        </div>
      </Dialog>
    );
  }

  if (confirm) {
    const isDelete = confirm === 'delete';
    const mutation = isDelete ? destroy : remove;
    return (
      <Dialog title={t(isDelete ? 'photo.delete.title' : 'photo.removeFromPerson.title', { name })} onClose={onClose}>
        <p>{t(isDelete ? 'photo.delete.body' : 'photo.removeFromPerson.body', { name })}</p>
        <PhotoError message={mutation.isError ? photoErrorMessage(mutation.error) : null} />
        <div className="actions">
          <ActionButton onClick={() => setConfirm(null)}>{t('common.cancel')}</ActionButton>
          <ActionButton
            danger
            disabled={mutation.isPending}
            onClick={() =>
              mutation.mutate(undefined, {
                onSuccess: () => void done(isDelete ? t('photo.notice.deleted') : t('photo.notice.removed', { name })),
              })
            }
          >
            {isDelete ? t('photo.delete.submit') : t('photo.removeFromPerson', { name })}
          </ActionButton>
        </div>
      </Dialog>
    );
  }

  const saveDate = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (invalid) return;
    save.mutate(typed === '' ? null : typed, { onSuccess: () => setEditing(false) });
  };

  return (
    <Dialog
      title={t('photo.viewer.title', { name: person ? name : (shows ?? []).map((p) => displayName(p)).join(', ') })}
      onClose={onClose}
    >
      <div className="photo-dialog">
        <img className="photo-full" src={photoUrl(photo.id, 'full')} alt="" />
        <div className="photo-dialog-facts">
          {editing ? (
            <form onSubmit={saveDate} noValidate>
              <TakenOnField value={text} onChange={setText} invalid={invalid && submitted} suggested={null} />
              <div className="actions">
                <ActionButton
                  onClick={() => {
                    setEditing(false);
                    setText(photo.takenOn ?? '');
                  }}
                >
                  {t('common.cancel')}
                </ActionButton>
                <button className="button primary" type="submit" disabled={save.isPending}>
                  {save.isPending ? t('common.saving') : t('photo.takenOn.save')}
                </button>
              </div>
            </form>
          ) : (
            <div>
              <strong>{t('photo.takenOn')}: </strong>
              {photo.takenOn
                ? formatDate({ value: photo.takenOn, precision: 'exactly' })
                : t('photo.takenOn.none')}{' '}
              {photo.permissions.edit ? (
                <ActionButton small onClick={() => setEditing(true)}>
                  {t('photo.takenOn.edit')}
                </ActionButton>
              ) : null}
            </div>
          )}
          <PhotoLocationLine photo={photo} onRemove={() => setConfirm('location')} />
          {shows && shows.length > 0 ? (
            <div>
              <strong>{t('media.shows')}: </strong>
              {shows.map((p, index) => (
                <span key={p.id}>
                  {index > 0 ? ', ' : ''}
                  <Link to={`/people/${p.id}`}>{displayName(p)}</Link>
                </span>
              ))}
            </div>
          ) : null}
          {isProfile ? <div className="muted">{t('photo.isProfile')}</div> : null}
        </div>
        <PhotoError message={failure ? photoErrorMessage(failure) : null} />
        <div className="actions wrap">
          {person && canEditPerson && !isProfile ? (
            <ActionButton
              disabled={setProfile.isPending}
              onClick={() =>
                setProfile.mutate(undefined, {
                  onSuccess: () =>
                    void done(
                      t('photo.notice.profileSet'),
                      person ? { personId: person.id, name, fresh: true } : undefined,
                    ),
                })
              }
            >
              {t('photo.setProfile')}
            </ActionButton>
          ) : null}
          {person && canEditPerson && isProfile ? (
            <ActionButton
              onClick={() => {
                onClose();
                openCrop({ personId: person.id, name });
              }}
            >
              {t('photo.crop.open')}
            </ActionButton>
          ) : null}
          {person && canEditPerson ? (
            <ActionButton onClick={() => setConfirm('remove')}>{t('photo.removeFromPerson', { name })}</ActionButton>
          ) : null}
          {mayTag ? <ActionButton onClick={() => setTagging('tag')}>{t('photo.tag.open')}</ActionButton> : null}
          {mayTag ? (
            <ActionButton onClick={() => setTagging('profile')}>{t('photo.tag.profileOpen')}</ActionButton>
          ) : null}
          {photo.permissions.delete ? (
            <ActionButton danger onClick={() => setConfirm('delete')}>
              {t('photo.delete')}
            </ActionButton>
          ) : null}
          <ActionButton primary onClick={onClose}>
            {t('photo.viewer.close')}
          </ActionButton>
        </div>
      </div>
    </Dialog>
  );
}

/** The small "Profile photo" marker on a thumbnail that is someone's profile photo (the tile's name says it in words). */
export function ProfilePhotoMarker() {
  return (
    <span className="photo-badge" aria-hidden="true">
      {t('photo.profileMarker')}
    </span>
  );
}

/** The Photos card on a profile. */
export function PhotosCard({ person, canEdit }: { person: Person; canEdit: boolean }) {
  const photos = usePersonPhotos(person.id);
  const { pick, pending, problem, uploaded, clearUploaded } = usePhotoUpload(person, { asProfile: false });
  const [open, setOpen] = useState<string | null>(null);
  const items = photos.data?.items ?? [];
  const current = items.find((item) => item.id === open) ?? null;
  const name = displayName(person);
  return (
    <section className="card stack" aria-labelledby="photos-title">
      <div className="profile-head">
        <div>
          <h2 id="photos-title">{t('photo.card.title')}</h2>
          <p className="muted small">{t('photo.card.help', { name })}</p>
        </div>
        {canEdit ? (
          <FilePicker label={t('photo.input.label')} busy={pending} onFile={pick}>
            {pending ? t('photo.uploading') : t('photo.add')}
          </FilePicker>
        ) : null}
      </div>
      <PhotoError message={problem} />
      {photos.isError ? <p className="muted">{photoErrorMessage(photos.error)}</p> : null}
      {photos.isSuccess && items.length === 0 ? (
        <p className="muted">{t(canEdit ? 'photo.card.emptyCanAdd' : 'photo.card.empty')}</p>
      ) : null}
      {items.length > 0 ? (
        <ul className="photo-grid" aria-label={t('photo.card.title')}>
          {items.map((item, index) => {
            const profile = person.photoMediaId === item.id;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={`photo-tile${profile ? ' is-profile' : ''}`}
                  aria-label={t('photo.open', {
                    n: index + 1,
                    count: items.length,
                    profile: profile ? t('photo.open.profile') : '',
                  })}
                  onClick={() => setOpen(item.id)}
                >
                  <img src={photoUrl(item.id, 'avatar')} alt="" loading="lazy" decoding="async" />
                  {profile ? <ProfilePhotoMarker /> : null}
                </button>
                <PhotoActions mediaId={item.id} people={item.people} known={{ [person.id]: canEdit }} />
              </li>
            );
          })}
        </ul>
      ) : null}
      {current ? (
        <PhotoDialog
          photo={current}
          person={person}
          isProfile={person.photoMediaId === current.id}
          canEditPerson={canEdit}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {uploaded ? <TakenOnDialog uploaded={uploaded} onClose={clearUploaded} /> : null}
    </section>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a photo was taken (step 59b, ADR 0047): the question after an upload whose picture carries a position, and the line in the
// photo viewer, where the uploader can also type one in (a scanned photo has none). Only the uploader and admins see any of it.
// The API decides everything again: who may, the rounding, and that a photo of a possible child has no location.
import type { LatLng, MediaInfo, PhotoLocation } from '@kinship/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import * as api from '../api.js';
import { useSession } from '../auth.js';
import { ActionButton } from '../components/ActionButton.js';
import { t } from '../i18n.js';
import { locationOfText, locationText, splitPair } from '../lib/location.js';
import { photoErrorMessage } from '../lib/photos.js';
import { useNotices } from '../notices.js';
import { peopleKey } from './queries.js';

/** Under peopleKey, so whatever changes a person or a tag asks again (it may hide or drop the location). */
const locationKey = (mediaId: string) => [...peopleKey, 'photo-location', mediaId];

function Check({
  label,
  help,
  checked,
  onChange,
}: {
  label: string;
  help?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div>
      <div className="check">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          aria-describedby={help ? `${id}-help` : undefined}
          onChange={(event) => onChange(event.target.checked)}
        />
        <label htmlFor={id}>{label}</label>
      </div>
      {help ? (
        <div id={`${id}-help`} className="muted small">
          {help}
        </div>
      ) : null}
    </div>
  );
}

const ExactCheck = (props: { checked: boolean; onChange: (checked: boolean) => void }) => (
  <Check label={t('photo.location.exact')} help={t('photo.location.exactHelp')} {...props} />
);

/** What the uploader chose about the position their picture carries. */
export interface LocationChoice {
  keep: boolean;
  exact: boolean;
}

/** Right after an upload: "Keep this photo's location", off until ticked, with the position as it would be stored. */
export function KeepLocationField({
  place,
  livingName,
  value,
  onChange,
}: {
  place: LatLng;
  /** The name of the person it was uploaded to when they are living: keeping it says where they were. */
  livingName: string | null;
  value: LocationChoice;
  onChange: (value: LocationChoice) => void;
}) {
  return (
    <fieldset className="photo-location">
      <legend>{t('photo.location')}</legend>
      <p className="muted small">{t('photo.location.offer')}</p>
      <Check
        label={t('photo.location.keep')}
        checked={value.keep}
        onChange={(keep) => onChange({ keep, exact: keep && value.exact })}
      />
      {value.keep ? (
        <>
          <ExactCheck checked={value.exact} onChange={(exact) => onChange({ ...value, exact })} />
          <p className="small">{t('photo.location.willKeep', { place: locationText(place, value.exact) })}</p>
        </>
      ) : null}
      {livingName ? <p className="muted small">{t('photo.location.living', { name: livingName })}</p> : null}
    </fieldset>
  );
}

/** Typing a position in, or changing the one that is kept. A pasted "40.446, -79.982" fills both fields. */
function LocationForm({
  photo,
  current,
  onClose,
}: {
  photo: MediaInfo;
  current: PhotoLocation | null;
  onClose: () => void;
}) {
  const id = useId();
  const client = useQueryClient();
  const { notify } = useNotices();
  const [latitude, setLatitude] = useState(current ? String(current.latitude) : '');
  const [longitude, setLongitude] = useState(current ? String(current.longitude) : '');
  const [exact, setExact] = useState(current?.exact ?? false);
  const [submitted, setSubmitted] = useState(false);
  const typed = locationOfText(latitude, longitude);
  const invalid = submitted && typed === null;
  const save = useMutation({
    mutationFn: (place: LatLng) => api.savePhotoLocation(photo.id, { ...place, exact }),
    onSuccess: (result) => {
      client.setQueryData(locationKey(photo.id), result);
      notify('success', t('photo.location.saved'));
      onClose();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (typed) save.mutate(typed);
  };
  const type = (text: string, set: (value: string) => void) => {
    const pair = splitPair(text);
    if (pair) {
      setLatitude(pair[0]);
      setLongitude(pair[1]);
    } else set(text);
  };
  // Not inputMode="decimal": a phone's decimal keypad has no minus.
  const field = (key: 'latitude' | 'longitude', value: string, set: (value: string) => void) => (
    <div className="field">
      <label htmlFor={`${id}-${key}`}>{t(`photo.location.${key}`)}</label>
      <input
        id={`${id}-${key}`}
        autoComplete="off"
        value={value}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={`${id}-hint`}
        onChange={(event) => type(event.target.value, set)}
      />
    </div>
  );
  return (
    <form onSubmit={onSubmit} noValidate aria-label={t('photo.location')}>
      <div className="photo-location-fields">
        {field('latitude', latitude, setLatitude)}
        {field('longitude', longitude, setLongitude)}
      </div>
      <div id={`${id}-hint`} className={invalid ? 'error' : 'muted small'} role={invalid ? 'alert' : undefined}>
        {t(invalid ? 'error.invalid_location' : 'photo.location.hint')}
      </div>
      <ExactCheck checked={exact} onChange={setExact} />
      <p className="muted small">{t('photo.location.livingAny')}</p>
      {save.isError ? (
        <div className="alert" role="alert">
          {photoErrorMessage(save.error)}
        </div>
      ) : null}
      <div className="actions">
        <ActionButton onClick={onClose}>{t('common.cancel')}</ActionButton>
        <button className="button primary" type="submit" disabled={save.isPending}>
          {save.isPending ? t('common.saving') : t('photo.location.save')}
        </button>
      </div>
    </form>
  );
}

/** Forgets a photo's location. The viewer asks first. */
export function useRemoveLocation(mediaId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.removePhotoLocation(mediaId),
    onSuccess: () => client.setQueryData(locationKey(mediaId), { location: null, allowed: true }),
  });
}

/**
 * The viewer's Location line, for the uploader and admins. Nothing at all for anyone else, for a photo of someone who may be under
 * 18, and for an admin looking at someone else's photo that has none (only the uploader may add one).
 */
export function PhotoLocationLine({ photo, onRemove }: { photo: MediaInfo; onRemove: () => void }) {
  const me = useSession(false).data?.user;
  const [editing, setEditing] = useState(false);
  const query = useQuery({
    queryKey: locationKey(photo.id),
    queryFn: ({ signal }) => api.fetchPhotoLocation(photo.id, signal),
    enabled: photo.permissions.location,
  });
  if (!photo.permissions.location) return null;
  if (query.isError) return <div className="muted small">{t('photo.location.loadError')}</div>;
  if (!query.data?.allowed) return null;
  const { location } = query.data;
  const maySet = me !== undefined && me.role !== 'user' && me.id === photo.uploadedBy;
  if (!location && !maySet) return null;
  if (editing) return <LocationForm photo={photo} current={location} onClose={() => setEditing(false)} />;
  return (
    <div>
      <strong>{t('photo.location')}: </strong>
      {location
        ? t(location.exact ? 'photo.location.isExact' : 'photo.location.isAbout', {
            place: locationText(location, location.exact),
          })
        : t('photo.location.none')}{' '}
      {maySet ? (
        <ActionButton small onClick={() => setEditing(true)}>
          {t(location ? 'photo.location.change' : 'photo.location.add')}
        </ActionButton>
      ) : null}{' '}
      {location ? (
        <ActionButton small onClick={onRemove}>
          {t('photo.location.remove')}
        </ActionButton>
      ) : null}
      <div className="muted small">{t('photo.location.whoSees')}</div>
    </div>
  );
}

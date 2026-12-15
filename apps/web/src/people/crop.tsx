// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The crop dialog (step 58c, ADR 0046): the person's profile photo behind a round window; drag it, zoom it with the slider, or move
// it with the arrow keys (+ and - zoom), then save. The square is the person's own: the photo never changes, and nobody else's
// picture does. "Use the automatic crop" goes back to the one made at upload. Cancel changes nothing.
//
// It opens from the camera menu ("Adjust crop") and the photo viewer, and by itself straight after any new profile photo, with the
// automatic crop filled in (cancelling then keeps the photo with the automatic crop). One dialog for the whole app, so every way
// of setting a profile photo can open it after the change, even from a dialog that has closed: `useOpenCrop()`.
import type { AvatarCrop } from '@kinship/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import * as api from '../api.js';
import { ActionButton } from '../components/ActionButton.js';
import { Dialog } from '../components/Dialog.js';
import { Loading } from '../components/States.js';
import { t } from '../i18n.js';
import {
  clampSquare,
  keyStep,
  moveSquare,
  placement,
  resizeSquare,
  sameSquare,
  sizeAtZoom,
  zoomOf,
} from '../lib/crop.js';
import type { Square } from '../lib/crop.js';
import { photoErrorMessage, photoUrl } from '../lib/photos.js';
import { useNotices } from '../notices.js';
import { PhotoError } from './photos.js';
import { peopleKey, useRefreshPeople } from './queries.js';

/** Whose crop, and whether it follows a new profile photo (the dialog then says that cancelling keeps the automatic crop). */
export interface CropTarget {
  personId: string;
  name: string;
  fresh?: boolean;
}

const CropContext = createContext<(target: CropTarget) => void>(() => undefined);

/** Opens the crop dialog for a person. Outside the provider (a test of one component) it does nothing. */
export const useOpenCrop = () => useContext(CropContext);

export function CropProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<CropTarget | null>(null);
  return (
    <CropContext.Provider value={setTarget}>
      {children}
      {target ? <CropDialog key={target.personId} target={target} onClose={() => setTarget(null)} /> : null}
    </CropContext.Provider>
  );
}

export const cropKey = (personId: string) => [...peopleKey, 'avatar-crop', personId] as const;

/** The window's side when it cannot be measured (a test without layout). */
const FALLBACK_VIEW = 280;

function CropDialog({ target, onClose }: { target: CropTarget; onClose: () => void }) {
  const crop = useQuery({
    queryKey: cropKey(target.personId),
    queryFn: ({ signal }) => api.fetchAvatarCrop(target.personId, signal),
    // Always the server's answer at the moment the dialog opens: the profile photo may have just changed.
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  return (
    <Dialog title={t('photo.crop.title', { name: target.name })} onClose={onClose}>
      {crop.isPending ? <Loading /> : null}
      <PhotoError message={crop.isError ? photoErrorMessage(crop.error) : null} />
      {crop.isError ? (
        <div className="actions">
          <ActionButton onClick={onClose}>{t('common.close')}</ActionButton>
        </div>
      ) : null}
      {crop.isSuccess ? <CropEditor target={target} start={crop.data} onClose={onClose} /> : null}
    </Dialog>
  );
}

function CropEditor({ target, start, onClose }: { target: CropTarget; start: AvatarCrop; onClose: () => void }) {
  const photo = { width: start.width, height: start.height };
  const first = clampSquare(start, photo);
  const [square, setSquare] = useState<Square>(first);
  const [view, setView] = useState(FALLBACK_VIEW);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; from: Square } | null>(null);
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const helpId = useId();
  const zoomId = useId();

  // The window is as wide as the dialog allows (at most 280 px): measured, and again when the screen turns.
  useLayoutEffect(() => {
    const measure = () => {
      const width = frame.current?.clientWidth ?? 0;
      setView(width > 0 ? width : FALLBACK_VIEW);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const save = useMutation({
    mutationFn: () => api.saveAvatarCrop(target.personId, { mediaId: start.mediaId, ...square }),
  });
  const reset = useMutation({ mutationFn: () => api.resetAvatarCrop(target.personId) });
  const failure = save.isError ? save.error : reset.isError ? reset.error : null;
  const busy = save.isPending || reset.isPending;

  const finish = async (notice: string) => {
    await refresh();
    notify('success', notice);
    onClose();
  };
  const onSave = () => {
    // Nothing moved: an automatic crop stays automatic (no file is made), a saved one stays as it is.
    if (sameSquare(square, first)) {
      onClose();
      return;
    }
    save.mutate(undefined, { onSuccess: () => void finish(t('photo.crop.saved', { name: target.name })) });
  };

  const place = placement(square, photo, view);
  const zoom = zoomOf(square, photo);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, from: square };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from || from.pointer !== event.pointerId) return;
    // The photo follows the finger, so the square moves the other way.
    const dx = (event.clientX - from.x) / place.scale;
    const dy = (event.clientY - from.y) / place.scale;
    setSquare(moveSquare(from.from, -dx, -dy, photo));
  };
  const onPointerUp = () => {
    drag.current = null;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = keyStep(square, event.shiftKey);
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const move = moves[event.key];
    if (move) {
      event.preventDefault();
      setSquare(moveSquare(square, move[0], move[1], photo));
      return;
    }
    if (event.key === '+' || event.key === '=' || event.key === '-') {
      event.preventDefault();
      const next = Math.min(100, Math.max(0, zoom + (event.key === '-' ? -10 : 10)));
      setSquare(resizeSquare(square, sizeAtZoom(next, photo), photo));
    }
  };

  return (
    <div className="crop stack">
      <p className="muted" id={helpId}>
        {t(target.fresh ? 'photo.crop.helpNew' : 'photo.crop.help')}
      </p>
      <div
        ref={frame}
        className="crop-window"
        role="group"
        tabIndex={0}
        aria-label={t('photo.crop.window', { name: target.name })}
        aria-describedby={helpId}
        data-autofocus
        data-crop={`${square.x},${square.y},${square.size}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
      >
        <img
          src={photoUrl(start.mediaId, 'full')}
          alt=""
          draggable={false}
          style={{ width: place.width, height: place.height, left: place.left, top: place.top }}
        />
      </div>
      <div className="field">
        <label htmlFor={zoomId}>{t('photo.crop.zoom')}</label>
        <input
          id={zoomId}
          type="range"
          min={0}
          max={100}
          step={1}
          value={zoom}
          disabled={sizeAtZoom(0, photo) === sizeAtZoom(100, photo)}
          onChange={(event) => setSquare(resizeSquare(square, sizeAtZoom(Number(event.target.value), photo), photo))}
        />
      </div>
      <PhotoError message={failure ? photoErrorMessage(failure) : null} />
      <div className="actions wrap">
        <ActionButton onClick={onClose}>{t('common.cancel')}</ActionButton>
        {start.automatic ? null : (
          <ActionButton
            disabled={busy}
            onClick={() =>
              reset.mutate(undefined, {
                onSuccess: () => void finish(t('photo.crop.resetDone', { name: target.name })),
              })
            }
          >
            {t('photo.crop.reset')}
          </ActionButton>
        )}
        <ActionButton primary disabled={busy} onClick={onSave}>
          {save.isPending ? t('common.saving') : t('photo.crop.save')}
        </ActionButton>
      </div>
    </div>
  );
}

/** Back to the automatic crop without opening the dialog (the camera menu's "Use the automatic crop"). */
export function useResetCrop(personId: string, name: string) {
  const refresh = useRefreshPeople();
  const { notify } = useNotices();
  const reset = useMutation({ mutationFn: () => api.resetAvatarCrop(personId) });
  return {
    pending: reset.isPending,
    run: () =>
      reset.mutate(undefined, {
        onSuccess: async () => {
          await refresh();
          notify('success', t('photo.crop.resetDone', { name }));
        },
        // The menu has closed: a failure is a warning that stays.
        onError: (error) => notify('warning', photoErrorMessage(error)),
      }),
  };
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from 'react';
import { avatarUrl } from '../lib/photos.js';

export type AvatarSize = 'sm' | 'md' | 'lg';

/**
 * A round picture of a person: their profile photo when they have one, their initials when they do not (or when the picture
 * cannot be loaded). It is decoration: the person's name is always written beside it, so the image has alt="" and the initials are
 * hidden from screen readers. The small 192 px variant is used at every size: the person's own crop when they saved one (step 58c,
 * `avatarId`), else the photo's own avatar.
 */
export function Avatar({
  photoMediaId,
  avatarId,
  initials,
  size = 'md',
  className = '',
}: {
  photoMediaId?: string | null | undefined;
  avatarId?: string | null | undefined;
  initials: string;
  size?: AvatarSize;
  className?: string;
}) {
  // A failed picture is remembered by its address, so a different photo or crop gets its own try.
  const [failed, setFailed] = useState<string | null>(null);
  const src = avatarUrl({ photoMediaId: photoMediaId ?? null, avatarId: avatarId ?? null });
  const show = src && failed !== src ? src : null;
  return (
    <span className={`ava ava-${size}${className ? ` ${className}` : ''}`} aria-hidden="true">
      {initials}
      {show ? (
        <img
          key={show}
          src={show}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(show)}
        />
      ) : null}
    </span>
  );
}

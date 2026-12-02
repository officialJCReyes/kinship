// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bell (step 57a, ADR 0045): the unread count in the header and a panel of the account's notifications. The panel is a
// disclosure (a button that shows and hides a region), not a dialog: Escape closes it and gives the focus back, a click
// outside closes it, and a change of page closes it. A new unread item is announced once, politely, never on the first load.
// Items are links; opening one marks it read. A SuperAdmin's update notice is the first item, with the banner's two buttons.
// The words are written here from ids and dates: nothing a name or a date is stored as text.
import { addDaysIso, localToday } from '@kinship/shared';
import type { AuthUser, NotificationItem } from '@kinship/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import * as api from '../api.js';
import { updatesKey, useUpdates } from '../admin/updates.js';
import { t } from '../i18n.js';
import { formatDate } from '../lib/dates.js';
import { useDisplay } from '../lib/display.js';
import { displayName } from '../lib/names.js';
import { UpdateDialog } from './UpdateDialog.js';
import type { MessageKey } from '@kinship/shared';

export const notificationsKey = ['notifications'] as const;
const REFRESH_MS = 5 * 60_000;

/**
 * The words for a birthday: "today" and "tomorrow" only while that is still true (the bell keeps items for weeks), "turns ...
 * on" while the day is ahead, "turned ... on" after it.
 */
function birthdayKey(occurrence: string, today: string): MessageKey {
  if (occurrence === today) return 'bell.birthday.day';
  if (occurrence === addDaysIso(today, 1)) return 'bell.birthday.1d';
  return occurrence > today ? 'bell.birthday.1w' : 'bell.birthday.past';
}

/** The sentence for one stored item. Ids and dates in, words out. */
export function itemText(item: NotificationItem, now = new Date()): string {
  const name = item.person ? displayName(item.person) : '';
  const date = formatDate({ value: item.occurrenceDate, precision: 'exactly' });
  const years = item.years ?? 0;
  switch (item.kind) {
    case 'birthday':
      return years > 0
        ? t(birthdayKey(item.occurrenceDate, localToday(now).value), { name, age: years, date })
        : t('bell.birthday.plain', { name, date });
    case 'remembrance':
      return years > 0 ? t('bell.remembrance', { name, years, date }) : t('bell.remembrance.plain', { name, date });
    case 'digest':
      return t('bell.digest', { date });
  }
}

const hrefOf = (item: NotificationItem) => (item.person ? `/people/${item.person.id}` : '/');

function BellIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      aria-hidden="true"
    >
      <path d="M6 17V11a6 6 0 0112 0v6l2 2H4z" />
      <path d="M10 21h4" />
    </svg>
  );
}

export function Bell({ user }: { user: AuthUser }) {
  // The panel is open on one page; a change of page closes it by itself.
  const location = useLocation();
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === location.pathname;
  const setOpen = (next: boolean) => setOpenOn(next ? location.pathname : null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const client = useQueryClient();
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useDisplay();

  const isSuper = user.role === 'superadmin';
  const feed = useInfiniteQuery({
    queryKey: notificationsKey,
    queryFn: ({ pageParam, signal }) => api.fetchNotifications(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
    refetchInterval: REFRESH_MS,
    refetchOnWindowFocus: true,
    staleTime: 60_000,
    retry: false,
  });
  const updates = useUpdates(isSuper && updateOpen);
  const first = feed.data?.pages[0];
  const items = feed.data?.pages.flatMap((page) => page.items) ?? [];
  const unread = first?.unread ?? 0;
  const update = first?.update ?? null;

  const refresh = () => client.invalidateQueries({ queryKey: notificationsKey });
  const markRead = useMutation({
    mutationFn: (request: { ids?: string[]; all?: boolean }) => api.markNotificationsRead(request),
    onSuccess: refresh,
  });
  const dismiss = useMutation({
    mutationFn: (version: string) => api.dismissUpdate({ version }),
    onSuccess: () => Promise.all([refresh(), client.invalidateQueries({ queryKey: updatesKey })]),
  });

  // A new unread item since the last look is said once, never at the first load.
  const seen = useRef<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (!first) return;
    if (seen.current !== null && first.unread > seen.current) {
      setAnnouncement(t('bell.announce', { count: first.unread - seen.current }));
    }
    seen.current = first.unread;
  }, [first]);

  // A click or tap outside closes the panel; Escape closes it and gives the focus back to the button.
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(event.target as Node)) setOpenOn(null);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    }
  };

  const unreadItems = items.filter((item) => !item.read);
  const openItem = (item: NotificationItem) => {
    if (!item.read) markRead.mutate({ ids: [item.id] });
    setOpen(false);
  };
  const badge = unread > 99 ? '99+' : String(unread);

  return (
    <div className="bell" ref={wrap} onKeyDown={onKeyDown}>
      <button
        type="button"
        ref={button}
        className="bell-button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={unread > 0 ? t('bell.labelUnread', { count: unread }) : t('bell.label')}
        onClick={() => setOpen(!open)}
      >
        <BellIcon />
        {unread > 0 ? (
          <span className="bell-badge" aria-hidden="true">
            {badge}
          </span>
        ) : null}
      </button>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      {open ? (
        <section id={panelId} className="card bell-panel" aria-label={t('bell.title')}>
          <div className="row between bell-head">
            <h2>{t('bell.title')}</h2>
            {unreadItems.length > 0 ? (
              <button
                type="button"
                className="button"
                disabled={markRead.isPending}
                onClick={() => markRead.mutate({ all: true })}
              >
                {t('bell.markAllRead')}
              </button>
            ) : null}
          </div>
          {feed.isError ? (
            <p role="alert" className="bell-empty">
              {t('bell.failed')}{' '}
              <button type="button" className="link-button" onClick={() => void feed.refetch()}>
                {t('bell.retry')}
              </button>
            </p>
          ) : null}
          {update ? (
            <div className="bell-item bell-update unread" role="group" aria-label={t('updates.banner.label')}>
              <div>
                <strong>{t('updates.banner.title', { version: update.to, current: update.from })}</strong>{' '}
                {update.security ? <span className="pill crit">{t('updates.security')}</span> : null}{' '}
                {update.line !== 'none' ? t(`updates.banner.${update.line}` as MessageKey) : null}
              </div>
              <div className="row">
                <button
                  type="button"
                  className="button primary"
                  onClick={() => {
                    setOpen(false);
                    setUpdateOpen(true);
                  }}
                >
                  {t('updates.whatsChanging')}
                </button>
                <button
                  type="button"
                  className="button"
                  disabled={dismiss.isPending}
                  onClick={() => dismiss.mutate(update.to)}
                >
                  {t('updates.banner.dismiss')}
                </button>
              </div>
            </div>
          ) : null}
          {feed.isSuccess && items.length === 0 && !update ? (
            <p className="bell-empty muted">{t('bell.empty')}</p>
          ) : null}
          {items.length > 0 ? (
            <ul className="plain bell-list">
              {items.map((item) => (
                <li key={item.id} className={`bell-item${item.read ? '' : ' unread'}`}>
                  <Link to={hrefOf(item)} onClick={() => openItem(item)}>
                    {itemText(item)}
                    <span className="sr-only"> ({item.read ? t('bell.read') : t('bell.unread')})</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
          {feed.hasNextPage ? (
            <button
              type="button"
              className="button"
              disabled={feed.isFetchingNextPage}
              onClick={() => void feed.fetchNextPage()}
            >
              {t('bell.showMore')}
            </button>
          ) : null}
          <div className="bell-foot">
            <Link to="/settings" onClick={() => setOpen(false)}>
              {t('bell.settings')}
            </Link>
          </div>
        </section>
      ) : null}
      {updateOpen && updates.data ? <UpdateDialog updates={updates.data} onClose={() => setUpdateOpen(false)} /> : null}
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Journey 17: the bell (step 57a, ADR 0045). The unread count in the button's name, the panel opened and closed from the keyboard
// (Escape gives the focus back), a birthday item written from ids and dates and opened to mark it read, the SuperAdmin's update
// notice with Dismiss, and the phone width (no sideways scroll, a 36 px button). The item is written into the
// table the way the daily job writes it (the job itself is covered by the api's tests: it runs once a day, from 08:00). Uses the SuperAdmin session every journey shares: no extra
// sign-in. Fictional Hale-style data only.
import { createPerson } from '../support/api.js';
import { surname } from '../support/data.js';
import { expect, test } from '../support/fixtures.js';
import { dbExec } from '../support/stack.js';

test('the bell counts, opens from the keyboard, opens an item and marks it read, dismisses the update notice, fits 360 px', async ({
  adminPage: page,
}) => {
  const family = surname('Hale');
  // The words "turns 36 today" are for the day itself, so the birthday is today (born in a leap year, so any day works).
  const today = dbExec(`select current_date::text`);
  const born = `1992-${today.slice(5)}`;
  const years = Number(today.slice(0, 4)) - 1992;
  const person = await createPerson(page.request, {
    givenName: 'Nora',
    surname: family,
    gender: 'female',
    birth: born,
  });
  const admin = dbExec(`select id from users where role = 'superadmin' order by created_at limit 1`);
  // The daily job makes nothing of its own for this account while the journey counts.
  dbExec(`update users set notify_birthday_lead = 'none' where id = '${admin}'`);
  dbExec(`delete from notifications`);
  dbExec(
    `insert into notifications (user_id, kind, subject_person_id, occurrence_date, lead)
     values ('${admin}', 'birthday', '${person.id}', '${today}', 'day')`,
  );
  // What a check that found 99.0.0 would have written, and that nothing is due for a month (as journey 12 does).
  const release = {
    version: '99.0.0',
    date: '2099-01-01',
    channel: 'stable',
    security: true,
    breaking: false,
    migration: true,
    notes: 'Notes.',
    upgradeNotes: null,
    details: true,
    githubUpdatedAt: '2099-01-01T00:00:00Z',
  };
  dbExec(
    `update update_check set status = 'ok', last_attempt_at = now(), last_success_at = now(), next_check_at = now() + interval '30 days', failures = 0, releases = '${JSON.stringify([release])}'::jsonb`,
  );
  dbExec(`update users set update_dismissed_version = null where id = '${admin}'`);

  try {
    await page.goto('/');
    // One birthday and the update notice.
    const bell = page.getByRole('button', { name: 'Notifications, 2 unread' });
    await expect(bell).toBeVisible();
    await expect(bell).toHaveAttribute('aria-expanded', 'false');

    // From the keyboard: Enter opens, Escape closes and gives the focus back.
    await bell.focus();
    await page.keyboard.press('Enter');
    const panel = page.getByRole('region', { name: 'Notifications' });
    await expect(panel).toBeVisible();
    await expect(bell).toHaveAttribute('aria-expanded', 'true');
    await expect(panel.getByText('KinShip 99.0.0 is available.', { exact: false })).toBeVisible();
    await expect(panel.getByText('Security update')).toBeVisible();
    const birthday = panel.getByRole('link', { name: new RegExp(`Nora ${family} turns ${years} today`) });
    await expect(birthday).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(bell).toBeFocused();

    // Opening the birthday goes to the person and marks it read.
    await page.keyboard.press('Enter');
    await birthday.click();
    await expect(page.getByRole('heading', { name: `Nora ${family}`, level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Notifications, 1 unread' })).toBeVisible();

    // Dismissing the update notice leaves nothing unread; the read item stays in the list.
    await page.getByRole('button', { name: 'Notifications, 1 unread' }).click();
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.getByRole('button', { name: 'Notifications', exact: true })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Update available' })).toHaveCount(0);
    await expect(panel.getByRole('link', { name: new RegExp(`Nora ${family} turns ${years} today`) })).toContainText(
      '(Read)',
    );

    // At phone width: no sideways scroll with the panel open, and a button that is at least 36 px tall.
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(panel).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    const box = await page.getByRole('button', { name: 'Notifications', exact: true }).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(36);
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(36);
    const panelBox = await panel.boundingBox();
    expect(panelBox!.x).toBeGreaterThanOrEqual(0);
    expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(360);
  } finally {
    dbExec(`delete from notifications`);
    dbExec(`update users set notify_birthday_lead = null where id = '${admin}'`);
    dbExec(`update update_check set releases = '[]'::jsonb`);
    dbExec(`update users set update_dismissed_version = null where id = '${admin}'`);
  }
});

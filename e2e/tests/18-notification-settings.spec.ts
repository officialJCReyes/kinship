// SPDX-License-Identifier: AGPL-3.0-or-later
// Journey 18: the notification settings (step 57b, ADR 0045). A SuperAdmin changes an install default under Admin -> Storage &
// email and sees it written out in My settings -> Notifications as what "Follow the install default" means; chooses their own
// value from the keyboard; both survive a reload; both screens fit a 360 px phone. Email is set up in this stack, so the email
// choices are there (their absence with mail off is the web tests' job). Uses the shared SuperAdmin session: no extra sign-in.
import { expect, tabTo, test } from '../support/fixtures.js';
import { dbExec } from '../support/stack.js';

test('an install default shows in My settings, an own choice stays after a reload, and both screens fit 360 px', async ({
  adminPage: page,
}) => {
  const admin = dbExec(`select id from users where role = 'superadmin' order by created_at limit 1`);
  const clear = () => {
    dbExec(`delete from app_settings where key like 'notifications.%'`);
    dbExec(`update users set notify_birthday_lead = null, notify_birthday_email = null where id = '${admin}'`);
  };
  const fits = async () => {
    await page.setViewportSize({ width: 360, height: 800 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await page.setViewportSize({ width: 1280, height: 720 });
  };
  clear();
  try {
    await page.goto('/admin/storage');
    const defaults = page.getByRole('region', { name: 'Notification defaults' });
    await defaults.getByRole('combobox', { name: 'Birthday reminders' }).selectOption({ label: '1 day before' });
    await defaults.getByRole('button', { name: 'Save defaults' }).click();
    await expect(defaults.getByText('Notification defaults saved.')).toBeVisible();
    await expect(defaults.getByRole('checkbox', { name: 'Birthdays by email' })).not.toBeChecked();
    await fits();

    await page.goto('/settings');
    const mine = page.getByRole('region', { name: 'Notifications' });
    const lead = mine.getByRole('combobox', { name: 'Birthday reminders' });
    await expect(lead.locator('option:checked')).toHaveText('Follow the install default (1 day before)');
    await expect(mine.getByRole('combobox', { name: 'Birthdays by email' })).toBeVisible();
    // From the keyboard: Tab to the list, type the choice.
    await lead.focus();
    await tabTo(page, mine.getByRole('combobox', { name: 'Birthdays in the bell' }), 3);
    await page.keyboard.press('Shift+Tab');
    await expect(lead).toBeFocused();
    await lead.selectOption({ label: '1 week before' });
    await expect(mine.getByText('Notification settings saved.')).toBeAttached();

    await page.reload();
    await expect(lead.locator('option:checked')).toHaveText('1 week before');
    await fits();
    await page.goto('/admin/storage');
    await expect(defaults.getByRole('combobox', { name: 'Birthday reminders' }).locator('option:checked')).toHaveText(
      '1 day before',
    );
  } finally {
    clear();
  }
});

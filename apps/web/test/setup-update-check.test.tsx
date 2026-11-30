// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The "Check for new versions" switch on the Review step: on by default, and sent in the one setup request.
//
// It used to be a second call after setup (PATCH /api/admin/updates/settings). These tests mocked that call as a success, so
// they passed while the real server refused it: since step 55 setup ends half-signed-in, and that cookie reaches nothing but
// enrolment. A mock cannot know the server's session rules, so the guard is at two other levels: the API test
// (apps/api/test/setup-check-updates.test.ts) shows the setup cookie cannot reach that call, and e2e 01 turns the switch off in
// the real wizard and reads the setting back. Here: the choice travels in POST /api/setup, and nothing else is sent.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calls } from './helpers.js';
import { create, toReview } from './setup-helpers.js';

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const box = () => screen.getByRole('checkbox', { name: 'Check for new versions' }) as HTMLInputElement;
const SETTINGS = 'PATCH /api/admin/updates/settings';
const found = (fetchMock: Parameters<typeof calls>[0], key: string) => calls(fetchMock).filter((c) => c === key);

describe('Review: Check for new versions', () => {
  it('is a switch that starts on, with its explanation behind an info button and no paragraph', async () => {
    await toReview();
    expect(box().checked).toBe(true);
    expect(document.body.textContent).not.toMatch(/Update notices/);
    const tip = screen.getByRole('button', { name: 'More about Check for new versions' });
    expect(tip).toBeTruthy();
    // The same explanation Admin → Updates uses, reachable by keyboard focus and read as the switch's description.
    expect(box().getAttribute('aria-describedby')).toBeTruthy();
    fireEvent.focus(tip);
    expect(
      (await screen.findAllByText(/Once a day KinShip reads the public release list on GitHub \(api\.github\.com\)/))
        .length,
    ).toBeGreaterThan(0);
  });

  /** The body of the one POST /api/setup, and every request made from the click on "Create my tree" on. */
  const afterCreate = async (fetchMock: Parameters<typeof calls>[0]) => {
    const before = calls(fetchMock).length;
    create();
    await waitFor(() => expect(calls(fetchMock)).toContain('POST /api/setup'));
    await waitFor(() => expect(document.body.textContent).not.toMatch(/Check your tree/));
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/setup');
    return {
      body: JSON.parse(String(call?.[1]?.body)) as Record<string, unknown>,
      sent: calls(fetchMock).slice(before),
    };
  };

  it('sends checkUpdates: true in the setup request when it is left on, and no other request', async () => {
    const fetchMock = await toReview();
    const { body, sent } = await afterCreate(fetchMock);
    expect(body.checkUpdates).toBe(true);
    expect(sent.filter((c) => !c.startsWith('GET '))).toEqual(['POST /api/setup']);
    expect(found(fetchMock, SETTINGS)).toEqual([]);
  });

  it('sends checkUpdates: false in the setup request when turned off, and never the settings call', async () => {
    const fetchMock = await toReview();
    fireEvent.click(box());
    expect(box().checked).toBe(false);
    const { body, sent } = await afterCreate(fetchMock);
    expect(body.checkUpdates).toBe(false);
    expect(sent.filter((c) => !c.startsWith('GET '))).toEqual(['POST /api/setup']);
    expect(found(fetchMock, SETTINGS)).toEqual([]);
  });

  it('keeps the choice when going back to another step and returning', async () => {
    await toReview();
    fireEvent.click(box());
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByRole('heading', { name: 'Add your children' });
    fireEvent.click(screen.getByRole('button', { name: 'Skip this step' }));
    await screen.findByRole('heading', { name: 'Check your tree' });
    expect(box().checked).toBe(false);
  });
});

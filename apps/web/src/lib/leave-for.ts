// SPDX-License-Identifier: AGPL-3.0-or-later

/** Sends the browser to another site (the single sign-on provider). One place, so tests can see where it would go. */
export function leaveFor(url: string): void {
  window.location.assign(url);
}

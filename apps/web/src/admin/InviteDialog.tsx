// SPDX-License-Identifier: AGPL-3.0-or-later
import { INVITATION_NOTE_MAX, ROLES_INVITABLE_BY } from '@kinship/shared';
import type { AuthUser, InvitationInput, LinkCreated, MessageKey, Person, Role } from '@kinship/shared';
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import * as api from '../api.js';
import { Dialog } from '../components/Dialog.js';
import { Field } from '../components/Field.js';
import { PersonPicker } from '../components/PersonPicker.js';
import { SelectField } from '../components/SelectField.js';
import { t } from '../i18n.js';
import { useAuthOptions, useSso } from '../lib/auth-options.js';
import { errorMessage } from '../lib/errors.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type InvitableRole = InvitationInput['role'];

/**
 * "Invite user": an email address, a role (only the ones this admin may invite), an optional person who has no account
 * yet, and an optional note. When email is set up, "Send by email" is ticked: KinShip emails the link, the answer carries no
 * token, and this dialog says where it went (`onEmailed`). Unticked, or with email off, it makes a link to copy: the response
 * (with the one-time token) goes to the parent through `onCreated` and is not kept here.
 *
 * Whether email is set up comes from GET /api/auth/options (`resetByEmail`), the one mail flag a Family Admin may read.
 */
export function InviteDialog({
  me,
  takenPersonIds,
  onCreated,
  onEmailed,
  onClose,
  inviteByEmail,
}: {
  /** Email is set up (Admin → Users' listing says so; step 56c). Undefined: fall back on the sign-in options. */
  inviteByEmail?: boolean | undefined;
  me: AuthUser;
  /** People who already have an account or an open invitation: they cannot be chosen. */
  takenPersonIds: readonly string[];
  onCreated: (created: LinkCreated, email: string) => void;
  /** The invitation went by email (the list should refresh; nothing to show). */
  onEmailed: (email: string) => void;
  onClose: () => void;
}) {
  const roles = ROLES_INVITABLE_BY[me.role].filter((role): role is InvitableRole => role !== 'superadmin');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>(roles.includes('user') ? 'user' : (roles[0] ?? 'user'));
  const [person, setPerson] = useState<Person | null>(null);
  const [note, setNote] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const options = useAuthOptions();
  const sso = useSso();
  const mailOn = inviteByEmail ?? options.data?.resetByEmail === true;
  // null: follow the default (ticked when email is set up). The box is shown only when email is set up.
  const [sendChoice, setSendChoice] = useState<boolean | null>(null);
  const sendEmail = mailOn && (sendChoice ?? true);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const sendId = useId();
  const doneButton = useRef<HTMLButtonElement>(null);

  const address = email.trim();
  const emailProblem = !EMAIL.test(address);
  const noteProblem = Array.from(note).length > INVITATION_NOTE_MAX;

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    setError(null);
    if (emailProblem || noteProblem) return;
    setBusy(true);
    try {
      const created = await api.createInvitation({
        email: address,
        role: role as InvitableRole,
        personId: person?.id ?? null,
        note: note.trim() === '' ? null : note.trim(),
        sendEmail,
      });
      if ('token' in created) {
        onCreated(created, address.toLowerCase());
        return;
      }
      setSentTo(address.toLowerCase());
      setBusy(false);
      onEmailed(address.toLowerCase());
      window.setTimeout(() => doneButton.current?.focus(), 0);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };

  if (sentTo !== null) {
    return (
      <Dialog title={t('invite.title')} onClose={onClose}>
        <div className="stack">
          <p role="status" className="invite-sent">
            {t('invite.sent', { email: sentTo })}
          </p>
          <p className="muted">{t('invite.sentHelp')}</p>
          <div className="actions">
            <button ref={doneButton} className="button primary" type="button" onClick={onClose}>
              {t('link.done')}
            </button>
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title={t('invite.title')} onClose={onClose}>
      <form className="stack" onSubmit={(event) => void onSubmit(event)} noValidate>
        <p className="muted">{t('invite.intro')}</p>
        {sso.providerName !== null ? (
          <p className="callout" role="note">
            {t('invite.sso', { provider: sso.providerName })}
          </p>
        ) : null}
        {error ? (
          <div className="alert" role="alert">
            {errorMessage(error)}
          </div>
        ) : null}
        <Field
          label={t('invite.email')}
          type="email"
          autoComplete="off"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          error={submitted && emailProblem ? t('invite.emailInvalid') : undefined}
        />
        <SelectField label={t('invite.role')} value={role} onChange={(event) => setRole(event.target.value as Role)}>
          {roles.map((value) => (
            <option key={value} value={value}>
              {t(`role.${value}` as MessageKey)}
            </option>
          ))}
        </SelectField>
        <PersonPicker label={t('invite.person')} value={person} onChange={setPerson} excludeIds={takenPersonIds} />
        <div className="muted field-help">{t('invite.personHelp')}</div>
        {role === 'member' && person === null ? (
          <div className="notice warning" role="note">
            {t('invite.memberWarning')}
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="invite-note">{t('invite.note')}</label>
          <textarea
            id="invite-note"
            rows={3}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            aria-invalid={submitted && noteProblem ? true : undefined}
          />
          <div className="muted field-help">{t('invite.noteHelp', { max: INVITATION_NOTE_MAX })}</div>
        </div>
        {mailOn ? (
          <div className="field">
            <div className="option tap">
              <input
                id={sendId}
                type="checkbox"
                checked={sendEmail}
                onChange={(event) => setSendChoice(event.target.checked)}
              />
              <label htmlFor={sendId}>{t('invite.sendEmail')}</label>
            </div>
            <div className="muted field-help">{sendEmail ? t('invite.sendEmailHelp') : t('invite.showLinkHelp')}</div>
          </div>
        ) : null}
        <div className="actions">
          <button className="button" type="button" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="button primary" type="submit" disabled={busy}>
            {busy ? t('invite.submitting') : sendEmail ? t('invite.submitEmail') : t('invite.submit')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

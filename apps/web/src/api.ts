// SPDX-License-Identifier: AGPL-3.0-or-later
import { CSRF_HEADER, CSRF_VALUE } from '@kinship/shared';
import { enterMaintenance } from './lib/maintenance.js';
import { reportVersionMismatch } from './lib/version-mismatch.js';
import type {
  OidcStartRequest,
  MarkReadRequest,
  NotificationChoices,
  NotificationDefaultsPatch,
  NotificationDefaultsResponse,
  NotificationSettingsResponse,
  NotificationsResponse,
  AccountEventsResponse,
  LocalPasswordRequest,
  SsoAdminStatus,
  SsoDiscoveryReport,
  OidcStartResponse,
  SetupResult,
  AcceptLinkRequest,
  AuthOptions,
  InvitationEmailed,
  SecureAccountResponse,
  AccountsResponse,
  AccountStateResponse,
  ChangeRoleInput,
  DeleteAccountInput,
  DeleteAccountPreview,
  ChangeRoleResponse,
  AddChildRequest,
  AddParentRequest,
  AddPartnerRequest,
  LinkableChildrenResponse,
  LinkUnionChildrenResponse,
  ReplacementPreview,
  ReplacementRequest,
  ReplacementResponse,
  PartnerResponse,
  AddSiblingRequest,
  SiblingResponse,
  BackupSettings,
  UpdateBackupAckRequest,
  UpdateDismissRequest,
  UpdateSettings,
  UpdatesResponse,
  WhatsNewResponse,
  BackupsResponse,
  FilesStatus,
  DeploymentStatus,
  MailStatus,
  MailTestStarted,
  MailPreview,
  MailTemplateDetail,
  MailTemplateSummary,
  DownloadTicket,
  MaintenanceStatus,
  RestoreCheck,
  RestoreRequest,
  ApiErrorCode,
  ApiHealth,
  ApiVersion,
  ChangePasswordRequest,
  ChildResponse,
  InvitationInput,
  LinkPersonInput,
  LinkPersonResponse,
  LinkPreview,
  LinkCreated,
  LinkLookup,
  LabelInput,
  LabelPatch,
  LabelResponse,
  LineageView,
  LoginRequest,
  MeResponse,
  ParentageResponse,
  PeoplePage,
  PersonDetail,
  PersonInput,
  PersonPatch,
  PersonResponse,
  SetupRequest,
  SetupStatus,
  SessionStage,
  SignInResult,
  TotpEnrolConfirmed,
  TotpEnrolStart,
  TotpRecoveryCodes,
  TotpReplaceRequest,
  TotpSignedIn,
  TotpStatus,
  RelationshipResponse,
  TreeResponse,
  UnionInput,
  UnionPatch,
  UpdateMeRequest,
  UpdateParentLinkRequest,
  LinkKind,
  MediaInfo,
  MediaPage,
  MediaTagRequest,
  AvatarCrop,
  AvatarCropRequest,
  MediaPatch,
  PersonPhotos,
  PhotoLocationRequest,
  PhotoLocationResponse,
  PhotoUploadResponse,
  UnionResponse,
} from '@kinship/shared';

/** A failed API call. `code` is the API's `error` value, when it sent one. */
export class ApiError extends Error {
  override name = 'ApiError';
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: ApiErrorCode,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }

  /** The path of the request field the API says is wrong (`family.children.1.birth`), when it names one. */
  get field(): string | undefined {
    const value = this.details.field;
    return typeof value === 'string' ? value : undefined;
  }

  get retryAfterSeconds(): number | undefined {
    const value = this.details.retryAfterSeconds;
    return typeof value === 'number' ? value : undefined;
  }
}

interface Reply {
  status: number;
  body: unknown;
}

async function send(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Reply> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET') headers[CSRF_HEADER] = CSRF_VALUE;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  if (response.status === 204) return { status: 204, body: undefined };
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    // A proxy error page (for example 502 when the API is down) is not JSON.
    throw new ApiError(`${path} did not return JSON`, response.status);
  }
  if (response.status === 503) {
    const details = asRecord(parsed);
    if (details.error === 'maintenance') enterMaintenance();
    if (details.error === 'version_mismatch') {
      reportVersionMismatch({
        web: typeof details.web === 'string' ? details.web : '',
        api: typeof details.api === 'string' ? details.api : '',
      });
    }
  }
  return { status: response.status, body: parsed };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function fail(path: string, reply: Reply): never {
  const details = asRecord(reply.body);
  const code = typeof details.error === 'string' ? (details.error as ApiErrorCode) : undefined;
  throw new ApiError(`${path} failed with ${reply.status}`, reply.status, code, details);
}

export async function fetchVersion(signal?: AbortSignal): Promise<ApiVersion> {
  const reply = await send('GET', '/api/version', undefined, signal);
  if (reply.status !== 200 || !('version' in asRecord(reply.body))) fail('/api/version', reply);
  return reply.body as ApiVersion;
}

/** 503 with a JSON body is a normal answer ("database unreachable"), not an error. */
export async function fetchHealth(signal?: AbortSignal): Promise<ApiHealth> {
  const reply = await send('GET', '/api/health', undefined, signal);
  if ((reply.status !== 200 && reply.status !== 503) || !('status' in asRecord(reply.body))) fail('/api/health', reply);
  return reply.body as ApiHealth;
}

export async function fetchSetupStatus(signal?: AbortSignal): Promise<SetupStatus> {
  const reply = await send('GET', '/api/setup/status', undefined, signal);
  if (reply.status !== 200 || typeof asRecord(reply.body).needsSetup !== 'boolean') fail('/api/setup/status', reply);
  return reply.body as SetupStatus;
}

/**
 * Who this browser is: signed in (`me`), half-signed-in as a SuperAdmin who still has the code step or the setup of an
 * authenticator to do (`pending`, step 55), or neither.
 */
export async function fetchSession(
  signal?: AbortSignal,
): Promise<{ me: MeResponse | null; pending: Exclude<SessionStage, 'full'> | null }> {
  const reply = await send('GET', '/api/auth/me', undefined, signal);
  if (reply.status === 401) {
    const code = asRecord(reply.body).error;
    return {
      me: null,
      pending: code === 'totp_required' ? 'totp' : code === 'enrolment_required' ? 'enrol' : null,
    };
  }
  if (reply.status !== 200 || !('user' in asRecord(reply.body))) fail('/api/auth/me', reply);
  return { me: reply.body as MeResponse, pending: null };
}

/** The password. A SuperAdmin's answer is the next step ({ next: 'totp' | 'enrol' }), not the account. */
export async function login(request: LoginRequest): Promise<SignInResult> {
  const reply = await send('POST', '/api/auth/login', request);
  if (reply.status !== 200) fail('/api/auth/login', reply);
  return reply.body as SignInResult;
}

/** The code step: a 6-digit code or a recovery code. */
export async function signInWithCode(code: string): Promise<TotpSignedIn> {
  const reply = await send('POST', '/api/auth/totp', { code });
  if (reply.status !== 200) fail('/api/auth/totp', reply);
  return reply.body as TotpSignedIn;
}

/** A new secret for the authenticator app (shown once), kept as the one being set up. */
export async function startEnrolment(): Promise<TotpEnrolStart> {
  const reply = await send('POST', '/api/auth/totp/enrol', {});
  if (reply.status !== 200) fail('/api/auth/totp/enrol', reply);
  return reply.body as TotpEnrolStart;
}

/** The first code from the app: turns two-step sign-in on and returns the recovery codes (shown once). */
export async function confirmEnrolment(code: string): Promise<TotpEnrolConfirmed> {
  const reply = await send('POST', '/api/auth/totp/enrol/confirm', { code });
  if (reply.status !== 200) fail('/api/auth/totp/enrol/confirm', reply);
  return reply.body as TotpEnrolConfirmed;
}

/** My settings (step 55c): two-step sign-in's status, for a SuperAdmin. */
export async function fetchTotpStatus(signal?: AbortSignal): Promise<TotpStatus> {
  const reply = await send('GET', '/api/auth/totp/status', undefined, signal);
  if (reply.status !== 200 || !('recoveryCodesLeft' in asRecord(reply.body))) fail('/api/auth/totp/status', reply);
  return reply.body as TotpStatus;
}

/** Ten new recovery codes in place of the old ones (shown once). Proof: a current code or an unused recovery code. */
export async function regenerateRecoveryCodes(code: string): Promise<TotpRecoveryCodes> {
  const reply = await send('POST', '/api/auth/totp/recovery-codes', { code });
  if (reply.status !== 200) fail('/api/auth/totp/recovery-codes', reply);
  return reply.body as TotpRecoveryCodes;
}

/** "Set up a new authenticator": the password and a code; answers the new key. The old one works until it is confirmed. */
export async function startReplacement(request: TotpReplaceRequest): Promise<TotpEnrolStart> {
  const reply = await send('POST', '/api/auth/totp/replace', request);
  if (reply.status !== 200) fail('/api/auth/totp/replace', reply);
  return reply.body as TotpEnrolStart;
}

/** The new app's first code: the new authenticator replaces the old one, with ten new recovery codes (shown once). */
export async function confirmReplacement(code: string): Promise<TotpEnrolConfirmed> {
  const reply = await send('POST', '/api/auth/totp/replace/confirm', { code });
  if (reply.status !== 200) fail('/api/auth/totp/replace/confirm', reply);
  return reply.body as TotpEnrolConfirmed;
}

// --- Single sign-on, the break glass from an SSO session (step 56b routes, step 56c screens) ---

/** "Set a local password": the current one only when the account has one. Ends no session. */
export async function setLocalPassword(request: LocalPasswordRequest): Promise<void> {
  const reply = await send('POST', '/api/auth/local-password', request);
  if (reply.status !== 204) fail('/api/auth/local-password', reply);
}

/** "Set up authenticator app" from an SSO session: a new key, shown once. */
export async function startSsoTotpSetup(): Promise<TotpEnrolStart> {
  const reply = await send('POST', '/api/auth/totp/setup', {});
  if (reply.status !== 200) fail('/api/auth/totp/setup', reply);
  return reply.body as TotpEnrolStart;
}

/** The new app's first code: the authenticator is live, ten recovery codes (shown once), a SuperAdmin when the groups say so. */
export async function confirmSsoTotpSetup(code: string): Promise<TotpEnrolConfirmed> {
  const reply = await send('POST', '/api/auth/totp/setup/confirm', { code });
  if (reply.status !== 200) fail('/api/auth/totp/setup/confirm', reply);
  return reply.body as TotpEnrolConfirmed;
}

export async function logout(): Promise<void> {
  const reply = await send('POST', '/api/auth/logout', {});
  if (reply.status !== 204) fail('/api/auth/logout', reply);
}

/** The account's own display setting: which family the charts follow for an adopted person. */
export async function updateMe(request: UpdateMeRequest): Promise<MeResponse> {
  const reply = await send('PATCH', '/api/auth/me', request);
  if (reply.status !== 200) fail('/api/auth/me', reply);
  return reply.body as MeResponse;
}

/** Is this the setup token? Resolves when it is; throws ApiError (invalid_setup_token, already_set_up, rate_limited) when not. */
export async function checkSetupToken(token: string): Promise<void> {
  const reply = await send('POST', '/api/setup/check', { token });
  if (reply.status !== 204) fail('/api/setup/check', reply);
}

// --- Backups (SuperAdmin only) ---

export async function fetchBackups(signal?: AbortSignal): Promise<BackupsResponse> {
  const reply = await send('GET', '/api/admin/backups', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/backups', reply);
  return reply.body as BackupsResponse;
}

export async function fetchFilesStatus(signal?: AbortSignal): Promise<FilesStatus> {
  const reply = await send('GET', '/api/admin/files', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/files', reply);
  return reply.body as FilesStatus;
}

/** The Deployment page: live facts about how this install runs (SuperAdmin only; never a secret). */
export async function fetchDeployment(signal?: AbortSignal): Promise<DeploymentStatus> {
  const reply = await send('GET', '/api/admin/deployment', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/deployment', reply);
  return reply.body as DeploymentStatus;
}

/** Admin → Sign-in & SSO (SuperAdmin only; never the client secret). */
export async function fetchSsoStatus(signal?: AbortSignal): Promise<SsoAdminStatus> {
  const reply = await send('GET', '/api/admin/sso', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/sso', reply);
  return reply.body as SsoAdminStatus;
}

/** "Test discovery": a fresh fetch of the issuer's discovery document. */
export async function testSsoDiscovery(): Promise<SsoDiscoveryReport> {
  const reply = await send('POST', '/api/admin/sso/test-discovery', {});
  if (reply.status !== 200) fail('/api/admin/sso/test-discovery', reply);
  return reply.body as SsoDiscoveryReport;
}

/** What the provider changed, newest first; `before` is the `next` of the page before. */
export async function fetchAccountEvents(before?: string, signal?: AbortSignal): Promise<AccountEventsResponse> {
  const query = new URLSearchParams({ limit: '20' });
  if (before) query.set('before', before);
  const path = `/api/admin/account-events?${query.toString()}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail('/api/admin/account-events', reply);
  return reply.body as AccountEventsResponse;
}

/** Unlink: the account's identity of the provider goes and its SSO sessions end (SuperAdmin only, never yourself). */
export async function unlinkIdentity(accountId: string): Promise<void> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/identity`;
  const reply = await send('DELETE', path);
  if (reply.status !== 204) fail(path, reply);
}

/** Admin → Storage & email: how email is set up and what the outbox holds (SuperAdmin only; never a secret). */
export async function fetchMailStatus(signal?: AbortSignal): Promise<MailStatus> {
  const reply = await send('GET', '/api/admin/mail', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/mail', reply);
  return reply.body as MailStatus;
}

/** "Send test to me": queues a test to the signed-in SuperAdmin's own address. The request names no recipient. */
export async function sendTestMail(): Promise<MailTestStarted> {
  const reply = await send('POST', '/api/admin/mail/test');
  if (reply.status !== 202) fail('/api/admin/mail/test', reply);
  return reply.body as MailTestStarted;
}

const templatePath = (id: string) => `/api/admin/mail/templates/${encodeURIComponent(id)}`;

/** Admin → Emails: every template, the reserved ("Next") ones last. */
export async function fetchMailTemplates(signal?: AbortSignal): Promise<MailTemplateSummary[]> {
  const reply = await send('GET', '/api/admin/mail/templates', undefined, signal);
  if (reply.status !== 200 || !Array.isArray(reply.body)) fail('/api/admin/mail/templates', reply);
  return reply.body as MailTemplateSummary[];
}

/** One template: its fields with their defaults and placeholders, and what the family changed. */
export async function fetchMailTemplate(id: string, signal?: AbortSignal): Promise<MailTemplateDetail> {
  const reply = await send('GET', templatePath(id), undefined, signal);
  if (reply.status !== 200) fail(templatePath(id), reply);
  return reply.body as MailTemplateDetail;
}

/** Saves the whole draft (the server keeps only what differs from the defaults). 400 invalid_template lists the problems. */
export async function saveMailTemplate(id: string, fields: Record<string, string>): Promise<MailTemplateDetail> {
  const reply = await send('PUT', templatePath(id), { fields });
  if (reply.status !== 200) fail(templatePath(id), reply);
  return reply.body as MailTemplateDetail;
}

/** Reset to default: every field of the template goes back to KinShip's text. */
export async function resetMailTemplate(id: string): Promise<MailTemplateDetail> {
  const reply = await send('DELETE', templatePath(id));
  if (reply.status !== 200) fail(templatePath(id), reply);
  return reply.body as MailTemplateDetail;
}

/** The draft rendered with the Hale sample and a link that goes nowhere. Nothing is saved or sent. */
export async function previewMailTemplate(
  id: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
): Promise<MailPreview> {
  const reply = await send('POST', `${templatePath(id)}/preview`, { fields }, signal);
  if (reply.status !== 200) fail(`${templatePath(id)}/preview`, reply);
  return reply.body as MailPreview;
}

/** "Send test to me" for one template: the saved text, to the signed-in SuperAdmin. The request names no recipient. */
export async function sendTemplateTest(id: string): Promise<MailTestStarted> {
  const reply = await send('POST', `${templatePath(id)}/test`);
  if (reply.status !== 202) fail(`${templatePath(id)}/test`, reply);
  return reply.body as MailTestStarted;
}

/** Starts a backup in the background (202). The page then polls fetchBackups. */
export async function startBackup(): Promise<void> {
  const reply = await send('POST', '/api/admin/backups');
  if (reply.status !== 202) fail('/api/admin/backups', reply);
}

export async function startBackupTest(): Promise<void> {
  const reply = await send('POST', '/api/admin/backups/test');
  if (reply.status !== 202) fail('/api/admin/backups/test', reply);
}

export async function fetchBackupSettings(signal?: AbortSignal): Promise<BackupSettings> {
  const reply = await send('GET', '/api/admin/backups/settings', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/backups/settings', reply);
  return reply.body as BackupSettings;
}

export async function updateBackupSettings(patch: Partial<BackupSettings>): Promise<BackupSettings> {
  const reply = await send('PATCH', '/api/admin/backups/settings', patch);
  if (reply.status !== 200) fail('/api/admin/backups/settings', reply);
  return reply.body as BackupSettings;
}

/** The SuperAdmin's password again, for a one-time ticket to download one encrypted archive. */
export async function requestDownloadTicket(name: string, password: string): Promise<DownloadTicket> {
  const reply = await send('POST', '/api/admin/backups/download-ticket', { name, password });
  if (reply.status !== 200) fail('/api/admin/backups/download-ticket', reply);
  return reply.body as DownloadTicket;
}

/** What a restore of this listed archive would do (changes nothing), and the ticket to confirm it with. */
export async function checkRestore(name: string): Promise<RestoreCheck> {
  const reply = await send('POST', '/api/admin/backups/restore-check', { name });
  if (reply.status !== 200) fail('/api/admin/backups/restore-check', reply);
  return reply.body as RestoreCheck;
}

/** Starts the restore (202). The site goes into maintenance mode; the page then shows the maintenance screen. */
export async function startRestore(request: RestoreRequest): Promise<void> {
  const reply = await send('POST', '/api/admin/backups/restore', request);
  if (reply.status !== 202) fail('/api/admin/backups/restore', reply);
}

/**
 * Where a restore is. Public, and not through `send`: a poll that fails (the api is restarting) is an answer, not an error, and a
 * 503 here must not report maintenance again. Resolves to null when the api cannot be reached.
 */
export async function fetchMaintenance(signal?: AbortSignal): Promise<MaintenanceStatus | null> {
  try {
    const response = await fetch('/api/maintenance', {
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {}),
    });
    if (response.status !== 200) return null;
    const body = asRecord(await response.json());
    return typeof body.phase === 'string' ? (body as unknown as MaintenanceStatus) : null;
  } catch {
    return null;
  }
}

/**
 * The first account is a SuperAdmin: the answer is { next: 'enrol' } (step 55). While single sign-on is on, no session starts:
 * the answer is { signIn: 'sso' } and the person signs in with the provider (step 56).
 */
export async function setup(request: SetupRequest): Promise<SetupResult> {
  const reply = await send('POST', '/api/setup', request);
  if (reply.status !== 201) fail('/api/setup', reply);
  return reply.body as SetupResult;
}

/**
 * Single sign-on (step 56): the provider's sign-in address for this browser. A POST, so an invitation's token travels in the
 * body and never in a URL; the api keeps it beside the sign-in's state. The caller sends the browser to `url`.
 */
export async function startSso(request: OidcStartRequest): Promise<OidcStartResponse> {
  const reply = await send('POST', '/api/auth/oidc/start', request);
  if (reply.status !== 200) fail('/api/auth/oidc/start', reply);
  return reply.body as OidcStartResponse;
}

// --- People, relationships and the tree. Every path here is in PEOPLE_ROUTES (a test checks it). ---

function succeeded(reply: Reply): boolean {
  return reply.status >= 200 && reply.status < 300;
}

export async function listPeople(
  params: { q?: string; cursor?: string | null; limit?: number; editable?: boolean },
  signal?: AbortSignal,
): Promise<PeoplePage> {
  const query = new URLSearchParams();
  if (params.q?.trim()) query.set('q', params.q.trim());
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.limit) query.set('limit', String(params.limit));
  // Only the people this account may change (the picker that tags a photo).
  if (params.editable) query.set('editable', 'true');
  const path = `/api/people${query.size ? `?${query}` : ''}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as PeoplePage;
}

export async function fetchPerson(id: string, signal?: AbortSignal): Promise<PersonDetail> {
  const path = `/api/people/${encodeURIComponent(id)}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as PersonDetail;
}

/** The people, relationships and parent links around one person (see TreeResponse). */
/** How `b` is related to `a`. Without `lineage` the API follows the signed-in account's own setting. */
export async function fetchRelationship(
  a: string,
  b: string,
  lineage?: LineageView,
  signal?: AbortSignal,
): Promise<RelationshipResponse> {
  const query = new URLSearchParams({ a, b });
  if (lineage) query.set('lineage', lineage);
  const path = `/api/relationship?${query}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as RelationshipResponse;
}

export async function fetchTree(
  id: string,
  options: { up: number; down: number; collateral?: boolean | 'siblings'; lineage?: LineageView },
  signal?: AbortSignal,
): Promise<TreeResponse> {
  const query = new URLSearchParams({ up: String(options.up), down: String(options.down) });
  // true: every other descendant of the top ancestors; 'siblings': only brothers and sisters and their families (no aunts, uncles, cousins).
  if (options.collateral) query.set('collateral', options.collateral === 'siblings' ? 'siblings' : 'true');
  // Without `lineage` the API follows the signed-in account's own setting.
  if (options.lineage) query.set('lineage', options.lineage);
  const path = `/api/tree/${encodeURIComponent(id)}?${query}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as TreeResponse;
}

export async function createPerson(input: PersonInput): Promise<PersonResponse> {
  const reply = await send('POST', '/api/people', input);
  if (!succeeded(reply)) fail('/api/people', reply);
  return reply.body as PersonResponse;
}

export async function updatePerson(id: string, patch: PersonPatch): Promise<PersonResponse> {
  const path = `/api/people/${encodeURIComponent(id)}`;
  const reply = await send('PATCH', path, patch);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as PersonResponse;
}

/** Without `confirm`, a person with relationships or children is refused with 409 confirm_required (and counts). */
export async function deletePerson(id: string, confirm: boolean): Promise<void> {
  const path = `/api/people/${encodeURIComponent(id)}${confirm ? '?confirm=true' : ''}`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
}

// --- Photos (ADR 0034). Every path here is in MEDIA_ROUTES (a test checks it). ---

/** One page of every photo of the family, newest first (see MediaPage). */
export async function fetchMedia(
  params: { person?: string | null; cursor?: string | null },
  signal?: AbortSignal,
): Promise<MediaPage> {
  const query = new URLSearchParams();
  if (params.person) query.set('person', params.person);
  if (params.cursor) query.set('cursor', params.cursor);
  const path = `/api/media${query.size ? `?${query}` : ''}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as MediaPage;
}

export async function fetchPersonPhotos(personId: string, signal?: AbortSignal): Promise<PersonPhotos> {
  const path = `/api/people/${encodeURIComponent(personId)}/photos`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as PersonPhotos;
}

/** The raw picture is the request body; the API decides what it is from its first bytes. */
export async function uploadPhoto(personId: string, file: Blob): Promise<PhotoUploadResponse> {
  const path = `/api/people/${encodeURIComponent(personId)}/photos`;
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        [CSRF_HEADER]: CSRF_VALUE,
        'Content-Type': file.type || 'application/octet-stream',
      },
      body: file,
    });
  } catch {
    throw new ApiError(`${path} could not be reached`);
  }
  let body: unknown = {};
  try {
    body = await response.json();
  } catch {
    // nginx answers 413 with a page, not JSON: the status alone says what happened.
  }
  const reply = { status: response.status, body };
  if (response.status === 503) {
    const details = asRecord(body);
    if (details.error === 'maintenance') enterMaintenance();
  }
  if (reply.status !== 201) fail(path, reply);
  return reply.body as PhotoUploadResponse;
}

export async function updateMedia(id: string, patch: MediaPatch): Promise<MediaInfo> {
  const path = `/api/media/${encodeURIComponent(id)}`;
  const reply = await send('PATCH', path, patch);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as MediaInfo;
}

export async function deleteMedia(id: string): Promise<void> {
  const path = `/api/media/${encodeURIComponent(id)}`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
}

/** Where a photo was taken (step 59, ADR 0047): for its uploader and admins; 403 for anyone else. */
export async function fetchPhotoLocation(mediaId: string, signal?: AbortSignal): Promise<PhotoLocationResponse> {
  const path = `/api/media/${encodeURIComponent(mediaId)}/location`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as PhotoLocationResponse;
}

/** Keeps or changes it (the uploader). The API rounds it unless `exact`. */
export async function savePhotoLocation(
  mediaId: string,
  request: PhotoLocationRequest,
): Promise<PhotoLocationResponse> {
  const path = `/api/media/${encodeURIComponent(mediaId)}/location`;
  const reply = await send('PUT', path, request);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as PhotoLocationResponse;
}

export async function removePhotoLocation(mediaId: string): Promise<void> {
  const path = `/api/media/${encodeURIComponent(mediaId)}/location`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
}

/** Tags a person in any family photo (step 58a). Tagging someone already in it is not an error. */
export async function tagPhoto(mediaId: string, personId: string): Promise<MediaInfo> {
  const path = `/api/media/${encodeURIComponent(mediaId)}/people`;
  const reply = await send('POST', path, { personId } satisfies MediaTagRequest);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as MediaInfo;
}

/** A person's crop of their profile photo (step 58c): the saved one, or the automatic one. */
export async function fetchAvatarCrop(personId: string, signal?: AbortSignal): Promise<AvatarCrop> {
  const path = `/api/people/${encodeURIComponent(personId)}/avatar-crop`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as AvatarCrop;
}

export async function saveAvatarCrop(personId: string, crop: AvatarCropRequest): Promise<AvatarCrop> {
  const path = `/api/people/${encodeURIComponent(personId)}/avatar-crop`;
  const reply = await send('PUT', path, crop);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as AvatarCrop;
}

/** Back to the automatic crop. */
export async function resetAvatarCrop(personId: string): Promise<void> {
  const path = `/api/people/${encodeURIComponent(personId)}/avatar-crop`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
}

/** Takes the photo off one person (it stays for the others). */
export async function removePhotoFromPerson(personId: string, mediaId: string): Promise<void> {
  const path = `/api/people/${encodeURIComponent(personId)}/photos/${encodeURIComponent(mediaId)}`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
}

export async function addChild(parentId: string, request: AddChildRequest): Promise<ChildResponse> {
  const path = `/api/people/${encodeURIComponent(parentId)}/children`;
  const reply = await send('POST', path, request);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as ChildResponse;
}

export async function addSibling(personId: string, request: AddSiblingRequest): Promise<SiblingResponse> {
  const path = `/api/people/${encodeURIComponent(personId)}/siblings`;
  const reply = await send('POST', path, request);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as SiblingResponse;
}

export async function addParent(childId: string, request: AddParentRequest): Promise<ParentageResponse> {
  const path = `/api/people/${encodeURIComponent(childId)}/parents`;
  const reply = await send('POST', path, request);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as ParentageResponse;
}

/** POST /api/people/:id/partners (ADR 0039): a partner, new or existing, the relationship and the children they share. */
export async function addPartner(personId: string, request: AddPartnerRequest): Promise<PartnerResponse> {
  const path = `/api/people/${encodeURIComponent(personId)}/partners`;
  const reply = await send('POST', path, request);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as PartnerResponse;
}

/** GET /api/people/:id/linkable-children: the children who hang from this person alone, for the Add relative checklists. */
export async function fetchLinkableChildren(
  personId: string,
  options: { partner?: string | null; exclude?: string | null } = {},
  signal?: AbortSignal,
): Promise<LinkableChildrenResponse> {
  const query = new URLSearchParams();
  if (options.partner) query.set('partner', options.partner);
  if (options.exclude) query.set('exclude', options.exclude);
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  const path = `/api/people/${encodeURIComponent(personId)}/linkable-children${suffix}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as LinkableChildrenResponse;
}

/** POST /api/unions/:id/children: children who hang from one partner alone now hang from the relationship. */
export async function linkUnionChildren(unionId: string, childIds: string[]): Promise<LinkUnionChildrenResponse> {
  const path = `/api/unions/${encodeURIComponent(unionId)}/children`;
  const reply = await send('POST', path, { childIds });
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as LinkUnionChildrenResponse;
}

/** GET /api/people/:id/replacement: what making this unknown parent a person on the tree would change. Saves nothing. */
export async function fetchReplacement(
  placeholderId: string,
  choice: { personId: string; unionId?: string | null },
  signal?: AbortSignal,
): Promise<ReplacementPreview> {
  const query = new URLSearchParams({ personId: choice.personId });
  if (choice.unionId) query.set('unionId', choice.unionId);
  const path = `/api/people/${encodeURIComponent(placeholderId)}/replacement?${query.toString()}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as ReplacementPreview;
}

/** POST /api/people/:id/replacement: the children move to that person and the unknown parent is gone. */
export async function replaceParent(placeholderId: string, body: ReplacementRequest): Promise<ReplacementResponse> {
  const path = `/api/people/${encodeURIComponent(placeholderId)}/replacement`;
  const reply = await send('POST', path, body);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as ReplacementResponse;
}

export async function removeParent(childId: string, parentId: string): Promise<ParentageResponse> {
  const path = `/api/people/${encodeURIComponent(childId)}/parents/${encodeURIComponent(parentId)}`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
  return (reply.body ?? { parentage: null, warnings: [] }) as ParentageResponse;
}

export async function createUnion(input: UnionInput): Promise<UnionResponse> {
  const reply = await send('POST', '/api/unions', input);
  if (!succeeded(reply)) fail('/api/unions', reply);
  return reply.body as UnionResponse;
}

export async function updateUnion(id: string, patch: UnionPatch): Promise<UnionResponse> {
  const path = `/api/unions/${encodeURIComponent(id)}`;
  const reply = await send('PATCH', path, patch);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as UnionResponse;
}

export async function createLabel(input: LabelInput): Promise<LabelResponse> {
  const reply = await send('POST', '/api/labels', input);
  if (!succeeded(reply)) fail('/api/labels', reply);
  return reply.body as LabelResponse;
}

export async function updateLabel(id: string, patch: LabelPatch): Promise<LabelResponse> {
  const path = `/api/labels/${encodeURIComponent(id)}`;
  const reply = await send('PATCH', path, patch);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as LabelResponse;
}

export async function deleteLabel(id: string): Promise<void> {
  const path = `/api/labels/${encodeURIComponent(id)}`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
}

export async function deleteUnion(id: string): Promise<void> {
  const path = `/api/unions/${encodeURIComponent(id)}`;
  const reply = await send('DELETE', path);
  if (!succeeded(reply)) fail(path, reply);
}

/** Change (or clear) the date of one set of a child's parent links. Admins only. */
export async function updateParentLink(
  childId: string,
  kind: LinkKind,
  request: UpdateParentLinkRequest,
): Promise<ParentageResponse> {
  const path = `/api/people/${encodeURIComponent(childId)}/parents/${kind}`;
  const reply = await send('PATCH', path, request);
  if (!succeeded(reply)) fail(path, reply);
  return reply.body as ParentageResponse;
}

// --- Admin: accounts, invitations and set-password links. Every path here is in ACCOUNT_ROUTES (a test checks it). ---

export async function fetchAccounts(signal?: AbortSignal): Promise<AccountsResponse> {
  const reply = await send('GET', '/api/admin/accounts', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/accounts', reply);
  return reply.body as AccountsResponse;
}

/**
 * The only answers that carry a link token. Callers keep them in component state only, never in a cache. With `sendEmail` the
 * answer is an InvitationEmailed instead: the link went by email and carries no token.
 */
export async function createInvitation(input: InvitationInput): Promise<LinkCreated | InvitationEmailed> {
  const reply = await send('POST', '/api/admin/invitations', input);
  if (reply.status !== 201) fail('/api/admin/invitations', reply);
  return reply.body as LinkCreated | InvitationEmailed;
}

/** Sends an invitation again by email, with a fresh link (the old email's link stops working). No token comes back. */
export async function resendInvitation(linkId: string): Promise<InvitationEmailed> {
  const path = `/api/admin/links/${encodeURIComponent(linkId)}/resend`;
  const reply = await send('POST', path, {});
  if (reply.status !== 200) fail(path, reply);
  return reply.body as InvitationEmailed;
}

export async function regenerateLink(linkId: string): Promise<LinkCreated> {
  const path = `/api/admin/links/${encodeURIComponent(linkId)}/regenerate`;
  const reply = await send('POST', path, {});
  if (reply.status !== 200) fail(path, reply);
  return reply.body as LinkCreated;
}

export async function revokeLink(linkId: string): Promise<void> {
  const path = `/api/admin/links/${encodeURIComponent(linkId)}/revoke`;
  const reply = await send('POST', path, {});
  if (reply.status !== 204) fail(path, reply);
}

export async function createSetPasswordLink(accountId: string): Promise<LinkCreated> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/set-password-link`;
  const reply = await send('POST', path, {});
  if (reply.status !== 201) fail(path, reply);
  return reply.body as LinkCreated;
}

/** Advice before linking an account to a person (the PUT checks everything again). */
export async function fetchLinkPreview(
  accountId: string,
  personId: string,
  signal?: AbortSignal,
): Promise<LinkPreview> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/link-preview?personId=${encodeURIComponent(personId)}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as LinkPreview;
}

/** Links an account to a person, or changes the link. `currentPersonId` is what the page believes it is now. */
export async function linkAccountPerson(accountId: string, input: LinkPersonInput): Promise<LinkPersonResponse> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/person`;
  const reply = await send('PUT', path, input);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as LinkPersonResponse;
}

export async function changeAccountRole(accountId: string, input: ChangeRoleInput): Promise<ChangeRoleResponse> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/role`;
  const reply = await send('PATCH', path, input);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as ChangeRoleResponse;
}

export async function disableAccount(accountId: string): Promise<AccountStateResponse> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/disable`;
  const reply = await send('POST', path, {});
  if (reply.status !== 200) fail(path, reply);
  return reply.body as AccountStateResponse;
}

export async function enableAccount(accountId: string): Promise<AccountStateResponse> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/enable`;
  const reply = await send('POST', path, {});
  if (reply.status !== 200) fail(path, reply);
  return reply.body as AccountStateResponse;
}

export async function fetchDeletePreview(accountId: string, signal?: AbortSignal): Promise<DeleteAccountPreview> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/delete-preview`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail(path, reply);
  return reply.body as DeleteAccountPreview;
}

/** The typed email goes in the body, never the URL, so it reaches no request log. */
export async function deleteAccount(accountId: string, input: DeleteAccountInput): Promise<void> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/delete`;
  const reply = await send('POST', path, input);
  if (reply.status !== 204) fail(path, reply);
}

export async function unlinkAccountPerson(accountId: string, currentPersonId: string): Promise<void> {
  const path = `/api/admin/accounts/${encodeURIComponent(accountId)}/person?currentPersonId=${encodeURIComponent(currentPersonId)}`;
  const reply = await send('DELETE', path);
  if (reply.status !== 204) fail(path, reply);
}

// --- Public links and passwords. ---

/** What a link is. The token goes in the BODY, never in the URL, so it reaches no access log. */
export async function lookupLink(token: string, signal?: AbortSignal): Promise<LinkLookup> {
  const reply = await send('POST', '/api/links/lookup', { token }, signal);
  if (reply.status !== 200) fail('/api/links/lookup', reply);
  return reply.body as LinkLookup;
}

/** Accepts an invitation or a set-password link; the answer is the signed-in account, or a SuperAdmin's next step. */
export async function acceptLink(request: AcceptLinkRequest): Promise<SignInResult> {
  const reply = await send('POST', '/api/links/accept', request);
  if (reply.status !== 201) fail('/api/links/accept', reply);
  return reply.body as SignInResult;
}

/** What the sign-in page may offer: whether "Forgot password?" sends an email, and single sign-on. */
export async function fetchAuthOptions(signal?: AbortSignal): Promise<AuthOptions> {
  const reply = await send('GET', '/api/auth/options', undefined, signal);
  if (reply.status !== 200) fail('/api/auth/options', reply);
  return reply.body as AuthOptions;
}

/**
 * "Forgot password?". The server gives every address the same answer, so this returns nothing and never throws: the page
 * shows one confirmation whatever happened (an answer, 429, or no answer at all).
 */
export async function requestPasswordReset(email: string): Promise<void> {
  try {
    await send('POST', '/api/auth/reset-request', { email });
  } catch {
    // Deliberately ignored: see above.
  }
}

/** "Yes, secure my account": signs the account out everywhere, locks it and emails a reset link. Only a click calls this. */
export async function secureAccount(token: string): Promise<SecureAccountResponse> {
  const reply = await send('POST', '/api/links/secure', { token });
  if (reply.status !== 200) fail('/api/links/secure', reply);
  return reply.body as SecureAccountResponse;
}

/** Changes the signed-in account's own password. The other devices are signed out; this one gets a new cookie. */
export async function changePassword(request: ChangePasswordRequest): Promise<void> {
  const reply = await send('POST', '/api/auth/password', request);
  if (reply.status !== 204) fail('/api/auth/password', reply);
}

// ---- Admin > Updates and What's new ----

export async function fetchUpdates(signal?: AbortSignal): Promise<UpdatesResponse> {
  const reply = await send('GET', '/api/admin/updates', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/updates', reply);
  return reply.body as UpdatesResponse;
}

export async function updateUpdateSettings(patch: Partial<UpdateSettings>): Promise<UpdateSettings> {
  const reply = await send('PATCH', '/api/admin/updates/settings', patch);
  if (reply.status !== 200) fail('/api/admin/updates/settings', reply);
  return reply.body as UpdateSettings;
}

/** Check now. Answers with the new status. */
export async function checkForUpdates(): Promise<UpdatesResponse> {
  const reply = await send('POST', '/api/admin/updates/check');
  if (reply.status !== 200) fail('/api/admin/updates/check', reply);
  return reply.body as UpdatesResponse;
}

/** The bell: the unread count, the update notice (a SuperAdmin only) and one page of items; `before` is the `next` of the page before. */
export async function fetchNotifications(before?: string, signal?: AbortSignal): Promise<NotificationsResponse> {
  const query = new URLSearchParams({ limit: '10' });
  if (before) query.set('before', before);
  const path = `/api/notifications?${query.toString()}`;
  const reply = await send('GET', path, undefined, signal);
  if (reply.status !== 200) fail('/api/notifications', reply);
  return reply.body as NotificationsResponse;
}

export async function markNotificationsRead(request: MarkReadRequest): Promise<void> {
  const reply = await send('POST', '/api/notifications/read', request);
  if (reply.status !== 200) fail('/api/notifications/read', reply);
}

export async function fetchNotificationSettings(signal?: AbortSignal): Promise<NotificationSettingsResponse> {
  const reply = await send('GET', '/api/notifications/settings', undefined, signal);
  if (reply.status !== 200) fail('/api/notifications/settings', reply);
  return reply.body as NotificationSettingsResponse;
}

export async function saveNotificationSettings(choices: NotificationChoices): Promise<NotificationSettingsResponse> {
  const reply = await send('PUT', '/api/notifications/settings', choices);
  if (reply.status !== 200) fail('/api/notifications/settings', reply);
  return reply.body as NotificationSettingsResponse;
}

export async function fetchNotificationDefaults(signal?: AbortSignal): Promise<NotificationDefaultsResponse> {
  const reply = await send('GET', '/api/admin/notification-defaults', undefined, signal);
  if (reply.status !== 200) fail('/api/admin/notification-defaults', reply);
  return reply.body as NotificationDefaultsResponse;
}

export async function saveNotificationDefaults(
  patch: NotificationDefaultsPatch,
): Promise<NotificationDefaultsResponse> {
  const reply = await send('PUT', '/api/admin/notification-defaults', patch);
  if (reply.status !== 200) fail('/api/admin/notification-defaults', reply);
  return reply.body as NotificationDefaultsResponse;
}

export async function dismissUpdate(request: UpdateDismissRequest): Promise<void> {
  const reply = await send('POST', '/api/admin/updates/dismiss', request);
  if (reply.status !== 204) fail('/api/admin/updates/dismiss', reply);
}

export async function ackUpdateBackup(request: UpdateBackupAckRequest): Promise<void> {
  const reply = await send('POST', '/api/admin/updates/backup-ack', request);
  if (reply.status !== 204) fail('/api/admin/updates/backup-ack', reply);
}

/** What changed since this admin last looked (or, with `latest`, the latest update whatever was seen). */
export async function fetchWhatsNew(latest = false, signal?: AbortSignal): Promise<WhatsNewResponse> {
  const reply = await send(
    'GET',
    latest ? '/api/updates/whats-new?latest=1' : '/api/updates/whats-new',
    undefined,
    signal,
  );
  if (reply.status !== 200) fail('/api/updates/whats-new', reply);
  return reply.body as WhatsNewResponse;
}

export async function markWhatsNewSeen(): Promise<void> {
  const reply = await send('POST', '/api/updates/whats-new/seen');
  if (reply.status !== 204) fail('/api/updates/whats-new/seen', reply);
}

// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Types, error codes and the route table for people, relationships and the tree.
// The API and the web app both import this file; a contract test in apps/api checks that the
// API registers exactly these routes and only ever answers with these error codes.

/** How to read a date: the event was exactly then, about then, before it or after it. */
export const DATE_PRECISIONS = ['exactly', 'about', 'before', 'after'] as const;
export type DatePrecision = (typeof DATE_PRECISIONS)[number];

/** A date as typed: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, with how to read it. */
export interface PartialDate {
  value: string;
  precision: DatePrecision;
}
/** What a client sends: the precision may be left out and then means "exactly". */
export interface PartialDateInput {
  value: string;
  precision?: DatePrecision;
}

export const GENDERS = ['male', 'female', 'other'] as const;
export type Gender = (typeof GENDERS)[number];

export const UNION_STATUSES = [
  'married',
  'divorced',
  'separated',
  'widowed',
  'engaged',
  'partner',
  'friends',
  'annulment',
  'unknown',
  'other',
] as const;
export type UnionStatus = (typeof UNION_STATUSES)[number];

/** Only these statuses have an end date (divorce, separation or annulment date). */
export const UNION_END_STATUSES = ['divorced', 'separated', 'annulment'] as const satisfies readonly UnionStatus[];

/** A parent-child link is a birth link (the default) or an adoptive link. A child has at most one set of each kind. */
export const LINK_KINDS = ['birth', 'adoptive'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** Which family a viewer's charts follow for an adopted person. Each account chooses its own; new accounts start on adoptive. */
export const LINEAGE_VIEWS = ['adoptive', 'birth'] as const;
export type LineageView = (typeof LINEAGE_VIEWS)[number];
export const DEFAULT_LINEAGE_VIEW: LineageView = 'adoptive';

export const NAME_MAX_LENGTH = 100;
/** Prefix (Dr.) and suffix (Jr.); the nickname uses NAME_MAX_LENGTH. */
export const AFFIX_MAX_LENGTH = 30;
/** A custom relationship label (Godmother, Guardian) and its optional reverse. */
export const LABEL_MAX_LENGTH = 60;
export const SEARCH_MAX_LENGTH = 100;
export const PEOPLE_PAGE_DEFAULT = 50;
export const PEOPLE_PAGE_MAX = 100;
export const TREE_MAX_GENERATIONS = 10;
/** A parent should be at least about this many years older than the child; otherwise the API warns (never blocks). */
export const MIN_PARENT_AGE_YEARS = 12;

/** What a client sends to create a person, and (every field optional) to change one. */
export interface PersonInput {
  givenName: string;
  /** The birth surname (the first or paternal surname). */
  surname: string;
  /** The second (maternal) surname. Null or blank means none. */
  secondSurname?: string | null;
  /** The surname taken at marriage. Null or blank means none. */
  marriedSurname?: string | null;
  /** Dr., Sir. Null or blank means none. */
  namePrefix?: string | null;
  /** Jr., II. Null or blank means none. */
  nameSuffix?: string | null;
  /** Null or blank means none. */
  nickname?: string | null;
  gender?: Gender | null;
  birth?: PartialDateInput | null;
  deceased?: boolean;
  death?: PartialDateInput | null;
}
/** A change to a person. `photoMediaId` sets (an id of a photo linked to this person) or clears (null) the profile photo. */
export type PersonPatch = Partial<PersonInput> & { photoMediaId?: string | null };

export interface Person {
  id: string;
  givenName: string;
  /** The birth surname (the first or paternal surname). */
  surname: string;
  secondSurname: string | null;
  marriedSurname: string | null;
  namePrefix: string | null;
  nameSuffix: string | null;
  nickname: string | null;
  gender: Gender | null;
  birth: PartialDate | null;
  deceased: boolean;
  death: PartialDate | null;
  /**
   * An "Unknown father/mother" stand-in with no name and no dates. `gender` only says which of the two it is (for the
   * label); it is never a sex to draw or show. Naming the person makes this false.
   */
  isPlaceholder: boolean;
  /** The profile photo (a photo linked to this person), or null. */
  photoMediaId: string | null;
  /**
   * The person's own crop of that photo (step 58b, ADR 0046): its picture is GET /api/avatars/:avatarId. null: the automatic crop,
   * the photo's own avatar (GET /api/media/:photoMediaId/avatar). A new id with every saved crop.
   */
  avatarId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Where a child hangs from: a union (two parents) or a single parent. Exactly one of the two is set.
 * `kind` says whether this is the birth set or the adoptive set, and `link` is the optional date of the link
 * (for example the year of the adoption).
 */
export interface Parentage {
  unionId: string | null;
  parentId: string | null;
  kind: LinkKind;
  link: PartialDate | null;
}

/** Both sets of a person's parents. A person with no adoptive set simply has `adoptive: null`. */
export interface ParentSets {
  birth: Parentage | null;
  adoptive: Parentage | null;
}

/** A child, and which kind of link they hang from this parent (or union) by. */
export interface ChildLink {
  id: string;
  kind: LinkKind;
  link: PartialDate | null;
  /** True when the child has an adoptive set (so a birth link to a parent reads "birth son", not just "son"). */
  adopted: boolean;
}

/** A partner relationship ("union"). `partnerIds` is sorted, so the same couple always looks the same. */
export interface Union {
  id: string;
  partnerIds: [string, string];
  status: UnionStatus;
  start: PartialDate | null;
  end: PartialDate | null;
  /** True when the server set Widowed itself (a partner died). A status changed by hand makes it false. */
  statusAuto: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UnionInput {
  partnerIds: [string, string];
  status: UnionStatus;
  start?: PartialDateInput | null;
  end?: PartialDateInput | null;
}
export interface UnionPatch {
  status?: UnionStatus;
  start?: PartialDateInput | null;
  end?: PartialDateInput | null;
}

/** What the signed-in account may do with one person (for showing or hiding buttons; the API checks again). */
export interface PersonPermissions {
  edit: boolean;
  delete: boolean;
  /** Add a child under this person (new child, from this person alone or from a union they are in). */
  addChild: boolean;
}

export interface UnionWithChildren extends Union {
  /** Everyone hanging from this relationship, birth and adoptive. */
  children: ChildLink[];
}

/**
 * A custom relationship label: `toId` IS the `label` OF `fromId` ("Carla is Marcus's Godmother": from Marcus, to Carla,
 * label Godmother, reverse Godchild). It is a note between two people, never a parent or partner link.
 */
export interface RelationshipLabel {
  id: string;
  fromId: string;
  toId: string;
  label: string;
  /** What `fromId` is to `toId` ("Godchild"); null when none was given. */
  reverseLabel: string | null;
  createdAt: string;
}

export interface LabelInput {
  fromId: string;
  toId: string;
  label: string;
  reverseLabel?: string | null;
}
/** The two people of a label never change; only its wording does. */
export interface LabelPatch {
  label?: string;
  reverseLabel?: string | null;
}

/** A label as one person's profile sees it. `direction` says which side of the label this person is. */
export interface PersonLabel {
  id: string;
  /** The other person (their id, and the person themselves so a profile can show a name without another request). */
  otherId: string;
  other: Person;
  /**
   * `from`: this person is `fromId`, so the other person is this person's `label`.
   * `to`: this person is `toId`, so they are the other person's `label` ("Godmother of Marcus"), or `reverseLabel`
   * names what the other person is to them ("Godchild") when one was given.
   */
  direction: 'from' | 'to';
  label: string;
  reverseLabel: string | null;
}

/**
 * A child of one of this person's partners that does not hang from this person: "Daniel's children from another
 * relationship". Followed the way the viewer's charts follow adopted people (their lineage view). `otherParent` is the
 * child's other parent when the child hangs from a relationship, null when they hang from the partner alone.
 * (The profile reads these for the relationship cards and, for a Married or Widowed relationship, the step titles.)
 */
export interface PartnerChild {
  /** The partner whose child this is. */
  partnerId: string;
  child: Person;
  kind: LinkKind;
  /** True when the child has an adoptive set. */
  adopted: boolean;
  otherParent: Person | null;
}

/** Response of POST and PATCH /api/labels. */
export interface LabelResponse {
  label: RelationshipLabel;
}

export interface PersonDetail {
  person: Person;
  /** Both sets of parents, whatever the viewer's lineage view (the profile always lists both families). */
  parents: ParentSets;
  /** Every union this person is a partner in, with the children hanging from it. */
  unions: UnionWithChildren[];
  /** Children who hang from this person alone. */
  singleParentChildren: ChildLink[];
  permissions: PersonPermissions;
  /** True when an account is linked to this person. */
  hasAccount: boolean;
  /** Custom relationship labels this person is part of (either side). They never affect the tree. */
  labels: PersonLabel[];
  /** Children of this person's partners who do not hang from this person (all relationships; one query, no per-partner requests). */
  partnerChildren: PartnerChild[];
}

export interface PeoplePage {
  items: Person[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

export interface TreePerson extends Person {
  /** True when this person has parents on the tree (so a chart can offer to open their family). */
  hasParents: boolean;
  /**
   * The family behind a second leaf: set when this person has a parent set that this response does NOT follow.
   * `kind` is the family it opens ("birth" or "adoptive") and `count` the people in it with their ancestors.
   * In the adoptive view that is the birth set of an adopted person. In the birth view it is their adoptive
   * set, even when no birth set is recorded.
   */
  otherFamily?: { kind: LinkKind; count: number };
  /**
   * How many known blood ancestors this person has, at any depth. Set only for a person who has parents that
   * are not in this response (the people a chart offers a leaf to), so "Show Priya's family (4 people)" can say 4.
   */
  ancestorCount?: number;
}

/** Response of GET /api/tree/:personId. Parentage is keyed by child id. */
export interface TreeResponse {
  /** The family this response follows for adopted people: the viewer's own setting, or the `lineage` override. */
  lineage: LineageView;
  focalId: string;
  /** Everyone the viewer may see (placeholders left out), for the chart's "N of M people" counter. */
  totalPeople: number;
  people: TreePerson[];
  unions: Union[];
  parentage: Record<string, Parentage>;
}

/** Things worth a second look that never block a save. */
export const WARNING_CODES = ['parent_too_young'] as const;
export type WarningCode = (typeof WARNING_CODES)[number];
export interface ApiWarning {
  code: WarningCode;
  childId: string;
  parentId: string;
  /** Years between the two birth years. */
  yearsDifference: number;
}

/** Response of POST /api/people and PATCH /api/people/:id. */
export interface PersonResponse {
  person: Person;
  warnings: ApiWarning[];
}
/** Response of POST /api/people/:id/children. */
export interface ChildResponse {
  person: Person;
  parentage: Parentage;
  warnings: ApiWarning[];
}
/** Response of POST and DELETE /api/people/:id/parents. `parentage` is null when no parent is left. */
export interface ParentageResponse {
  parentage: Parentage | null;
  warnings: ApiWarning[];
  /** POST with `parent`: the parent it created. */
  person?: Person;
}
/** Response of POST and PATCH /api/unions, and GET /api/unions/:id. */
export interface UnionResponse {
  union: UnionWithChildren;
}

/**
 * A child who hangs from one parent alone (a set of `kind` with that parent only) and can be linked to a second parent
 * (ADR 0039). Listed by GET /api/people/:id/linkable-children; the link keeps `kind`.
 */
export interface LinkableChild {
  child: Person;
  kind: LinkKind;
}
/** Response of GET /api/people/:id/linkable-children. Oldest first (unknown birth dates last). */
export interface LinkableChildrenResponse {
  children: LinkableChild[];
}
/** The most children one request may link. */
export const MAX_LINK_CHILDREN = 50;
/**
 * Body of POST /api/unions/:id/children: children who hang from one partner of the relationship alone, to hang from the
 * relationship instead (both partners become their parents, the kind of each link is kept). All or nothing.
 */
export interface LinkUnionChildrenRequest {
  childIds: string[];
}
/** Response of POST /api/unions/:id/children: the relationship with its children, and any warnings for the links. */
export interface LinkUnionChildrenResponse {
  union: UnionWithChildren;
  warnings: ApiWarning[];
}

/** Body of PATCH /api/people/:id/parents/:kind: the date of the link (null clears it). */
export interface UpdateParentLinkRequest {
  link: PartialDateInput | null;
}

export interface DeletePreview {
  /** Unions that would be deleted with the person. */
  unions: number;
  /** Children who would keep one parent instead of two, or lose their only parent. */
  children: number;
  /** Photos that show only this person: they are deleted with them (a photo of someone else too stays). */
  photos: number;
}

/**
 * Body of POST /api/people/:id/parents: an existing person (`parentId`) or a new one (`parent`), exactly one of the two.
 * `linkChildren` (ADR 0039): when this child had one parent of that kind, the other children who hang from that parent alone
 * and are also the new parent's; they move to the same relationship, each keeping its kind. All in one transaction.
 */
export interface AddParentRequest {
  parentId?: string;
  parent?: PersonInput;
  linkChildren?: string[];
  /** Birth by default. Adoptive is for admins only. */
  kind?: LinkKind;
  /** The date of the link (for an adoption, its year or decree date). Optional. */
  link?: PartialDateInput | null;
  /** Needed only when the child would have two parents who have more than one union together. */
  unionId?: string;
}
export interface AddChildRequest {
  child: PersonInput;
  /** Birth by default. A Member can only add birth links. */
  kind?: LinkKind;
  /** The date of the link, optional. */
  link?: PartialDateInput | null;
  /** A union that includes the person the child is added under. Omit to hang the child from that person alone. */
  unionId?: string;
}

/**
 * Body of POST /api/people/:id/partners (ADR 0039): an existing person (`partnerId`) or a new one (`partner`), exactly one,
 * the relationship's status and dates, and `linkChildren`: children who hang from this person alone and are also the
 * partner's, to hang from the new relationship (each keeps its kind). All in one transaction.
 */
export interface AddPartnerRequest {
  partnerId?: string;
  partner?: PersonInput;
  union: Omit<UnionInput, 'partnerIds'>;
  linkChildren?: string[];
}
/** Response of POST /api/people/:id/partners: the partner (new or existing), the new relationship with its children. */
export interface PartnerResponse {
  person: Person;
  union: UnionWithChildren;
  warnings: ApiWarning[];
}

/** Body of POST /api/people/:id/siblings: a new brother or sister, with the parents they share with this person. */
export interface AddSiblingRequest {
  sibling: PersonInput;
  /** Birth by default. Adoptive needs an adoptive set already recorded. */
  kind?: LinkKind;
  /** The date of the link (for an adoption, its year or decree date). Optional. */
  link?: PartialDateInput | null;
}
/** Response of POST /api/people/:id/siblings. `placeholders` lists the "Unknown" parents it had to create (empty when it reused existing parents). */
export interface SiblingResponse {
  person: Person;
  parentage: Parentage;
  placeholders: Person[];
  warnings: ApiWarning[];
}

/**
 * Body of POST /api/people/:id/replacement (ADR 0048): the real person an unknown parent (`:id`, a placeholder) turns out to be.
 * `unionId` names the relationship of that person the children join; it is one of the preview's `choices`.
 */
export interface ReplacementRequest {
  personId: string;
  unionId?: string;
}
/** Response of POST /api/people/:id/replacement. `removed` lists the unknown parents that are gone. */
export interface ReplacementResponse {
  person: Person;
  children: LinkableChild[];
  removed: Person[];
  warnings: ApiWarning[];
}
/** A relationship of the real person the children could join. */
export interface ReplacementChoice {
  union: Union;
  partner: Person;
}
/** What happens to one relationship of the unknown parent. It always goes; its children are in `target` or a new one. */
export interface ReplacementRelationship {
  /** `joined`: the children join `target`. `created`: a new relationship takes over the status and dates of `from`. */
  outcome: 'joined' | 'created';
  from: Union;
  /** The other parent in it now. */
  other: Person;
  /** The children's other parent afterwards: `other`, unless a chosen relationship replaces them too. */
  partner: Person;
  target: Union | null;
  /** `from` had a status other than Unknown, or a date, and the children join a relationship with its own: these are lost. */
  detailsLost: boolean;
}
/**
 * Response of GET /api/people/:id/replacement?personId=&unionId=: what replacing would do. Nothing is saved. With a `refusal`,
 * the POST would answer that code, and `removed`, `labels` and `warnings` are empty.
 */
export interface ReplacementPreview {
  person: Person;
  children: LinkableChild[];
  relationships: ReplacementRelationship[];
  /** Relationships that may be named as `unionId`. With `union_ambiguous` as the refusal, one has to be. */
  choices: ReplacementChoice[];
  removed: Person[];
  /** Custom labels that move to the real person. */
  labels: number;
  warnings: ApiWarning[];
  refusal: { code: PeopleErrorCode; childId?: string } | null;
}

/** Error codes for people, relationships and the tree. Every one has an `error.<code>` message. */
export const PEOPLE_ERROR_CODES = [
  'forbidden',
  'person_not_found',
  'union_not_found',
  'invalid_given_name',
  'invalid_surname',
  'invalid_second_surname',
  'invalid_married_surname',
  'invalid_name_prefix',
  'invalid_name_suffix',
  'invalid_nickname',
  'invalid_gender',
  'invalid_date',
  'invalid_precision',
  'invalid_union_status',
  'invalid_cursor',
  'partners_identical',
  'duplicate_relationship',
  'end_date_not_allowed',
  'union_has_children',
  'parent_is_self',
  'child_is_partner',
  'too_many_parents',
  'parent_already_linked',
  'would_create_cycle',
  'union_ambiguous',
  'union_parent_mismatch',
  'parent_not_found',
  'person_has_account',
  'confirm_required',
  'same_person_both_kinds',
  'invalid_link_kind',
  'invalid_lineage',
  'invalid_label',
  'label_not_found',
  'duplicate_label',
  'sibling_needs_parent',
  'placeholder_needs_name',
  'child_not_linkable',
  'not_a_placeholder',
  'placeholder_has_parents',
] as const;
export type PeopleErrorCode = (typeof PEOPLE_ERROR_CODES)[number];

/** Permission rules, in words, for the route table below. */
export type RouteAccess =
  | 'signed-in' // any signed-in account
  | 'superadmin' // the SuperAdmin only
  | 'admin' // SuperAdmin and Family Admin
  | 'admin-or-own-person' // admins, and a Member for their own person (and people they added in their line)
  | 'admin-or-own-line' // admins, and a Member under themselves or their descendants
  | 'admin-or-own-union'; // admins, and a Member for a union they are a partner in

export interface RouteSpec {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  access: RouteAccess;
}

/** Every people, relationship, label and tree route. The API registers exactly these (checked by a test). */
export const PEOPLE_ROUTES = [
  { method: 'GET', path: '/api/people', access: 'signed-in' },
  { method: 'POST', path: '/api/people', access: 'admin' },
  { method: 'GET', path: '/api/people/:id', access: 'signed-in' },
  { method: 'PATCH', path: '/api/people/:id', access: 'admin-or-own-person' },
  { method: 'DELETE', path: '/api/people/:id', access: 'admin' },
  { method: 'POST', path: '/api/people/:id/children', access: 'admin-or-own-line' },
  { method: 'POST', path: '/api/people/:id/siblings', access: 'admin' },
  { method: 'POST', path: '/api/people/:id/parents', access: 'admin' },
  { method: 'POST', path: '/api/people/:id/partners', access: 'admin' },
  { method: 'DELETE', path: '/api/people/:id/parents/:parentId', access: 'admin' },
  { method: 'PATCH', path: '/api/people/:id/parents/:kind', access: 'admin' },
  { method: 'GET', path: '/api/people/:id/linkable-children', access: 'admin' },
  { method: 'GET', path: '/api/people/:id/replacement', access: 'admin' },
  { method: 'POST', path: '/api/people/:id/replacement', access: 'admin' },
  { method: 'POST', path: '/api/unions', access: 'admin' },
  { method: 'GET', path: '/api/unions/:id', access: 'signed-in' },
  { method: 'PATCH', path: '/api/unions/:id', access: 'admin-or-own-union' },
  { method: 'DELETE', path: '/api/unions/:id', access: 'admin' },
  { method: 'POST', path: '/api/unions/:id/children', access: 'admin' },
  { method: 'POST', path: '/api/labels', access: 'admin' },
  { method: 'PATCH', path: '/api/labels/:id', access: 'admin' },
  { method: 'DELETE', path: '/api/labels/:id', access: 'admin' },
  { method: 'GET', path: '/api/tree/:personId', access: 'signed-in' },
  { method: 'GET', path: '/api/relationship', access: 'signed-in' },
] as const satisfies readonly RouteSpec[];

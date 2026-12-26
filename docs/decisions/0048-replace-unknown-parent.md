# 0048. Replacing an unknown parent with someone on the tree

- Status: **Accepted** (step 60, #263; decision 19 of the 0.4.0 plan and the step 60 plan). 60a is the API, 60b the dialog.
- Date: 2026-12-26
- Amends: [0019 Placeholder parents](0019-placeholder-parents.md)
- Builds on: [0007 Adoptive and birth parents](0007-adoption-parentage.md), [0039 Linking existing children](0039-link-existing-children.md)
- Migration: none.

## Context

Someone added with no parents gets an "Unknown father" and an "Unknown mother" when they are given a brother or sister. Until now a
placeholder became a real person only by getting a name. When the real person was already on the tree, that made them a second time.

## Decisions

### What a replacement does
Admins only. The placeholder X turns out to be the real person R. For each relationship of X with another parent Y:
- **R and Y have a relationship already:** the children join it, and X's relationship is deleted. The one that stays keeps its own
  status and dates. The preview says so when the deleted one had a status other than Unknown, or a date (`detailsLost`).
- **They have several:** the caller names one (`unionId`; 409 `union_ambiguous` otherwise).
- **They have none:** a new relationship of R and Y takes over the status and dates, and the old one is deleted. The partners of a
  relationship never change (KS014), so it cannot be edited in place. An automatic Widowed stays automatic.
- **Y is unknown too, and the caller names a relationship of R with a real person W:** the children join R and W. Y goes as well when
  nothing else hangs from them. This is "the unknown pair are Walter and Rosa" in one action. It is offered, never assumed.

Children who hang from X alone hang from R alone. **All of X's children move**: a placeholder stands for one person, and a child
who is not R's is taken off the unknown parent first. Every child keeps the kind and the date of the link. Custom labels move to
the real person, without duplicates. Then X is deleted; there is no undo.

### What is refused
- X is not a placeholder: 409 `not_a_placeholder`. R does not exist or is a placeholder: 404 `person_not_found`.
- R is the other parent: 400 `partners_identical`. A `unionId` that does not fit: 400 `union_parent_mismatch`.
- X has parents of their own, or Y has and would go too: 409 `placeholder_has_parents`. No screen makes such a placeholder.
- What the database refuses for any parent link (R is one of the children or descends from one, or would be in both of a child's
  sets), with the `childId`.

A sex other than "father" or "mother" suggests is not refused: on a placeholder it is only a label. A parent much too young is a
warning, as everywhere.

### The preview is the action, rolled back
`GET /api/people/:id/replacement?personId=&unionId=` makes the whole change in a transaction and rolls it back, then answers what
happened, or the `refusal`. A separate calculation would have to repeat the database's rules and could drift from them. The cost is
that a preview briefly takes the same locks as a change; it is an admin's click, not a listing.
`POST /api/people/:id/replacement { personId, unionId? }` makes the change.

### The dialog
"This is someone on the tree" is on the unknown parent's panel and profile, and beside them in a child's Parents list. The admin finds
the person by name and reads what will change, from the preview, before "Replace" can be pressed. When the person has relationships
that could be joined, "Who is the other parent?" is asked with nothing chosen beforehand; "Leave as Unknown father" is one of the
answers, except when one of several relationships has to be named. The children and partners of the unknown parent are left out of
the search. The preview is never kept: it is asked for again each time.

### Two requests at once
The parentage lock (the advisory lock `kinship_check_parentage` takes for every parent link) is taken before anything is read, and
then the two people's rows. Without it, a child added to X in between would lose that parent silently, because deleting a person
removes the links to them. The lock comes before the rows, the order in which adding a child takes them.

### Two gaps closed in ADR 0019
- `POST /api/people/:id/siblings` on a placeholder is 404, as `/parents` and `/partners` are. It used to add unknown grandparents.
- `DELETE /api/people/:id/parents/:parentId` removes an unknown pair with its last child. It used to leave the pair behind.

## Consequences
- A Member whose own person is R gets the moved children, and their descendants, in their line, as with any new parent link.
- An address of X (`/tree/X`, `/people/X`) no longer exists afterwards; the web app goes to R.
- Merging two real people stays out of scope.

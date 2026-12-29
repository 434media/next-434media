// The visibility filter over a whole core view, and the Lookup's. Pure (no Firestore), so it is tested directly
// (lib/__tests__/core-model-personal.test.ts, lib/__tests__/core-model-lookup.test.ts); lib/core-model/read.ts applies
// it to every read.

import type { AdminRole } from "@/lib/session-cookie"
import { isInboxArrival, type CoreView } from "./assemble"
import { namesFor } from "./history-names"
import { isInLookup } from "./lookup-mark"
import { canSee, type VisibilityViewer } from "./visibility"

export interface Viewer extends VisibilityViewer {
  role?: AdminRole | null
  superAdmin?: boolean
  /** The founder (ADMIN_FOUNDER_EMAIL, verified sign-in): the only viewer of `private` records. */
  founder?: boolean
}

/**
 * The part of a view a viewer may see, as the CRM. People and Organizations they may not see are removed, with every
 * link and activity that touches them; an activity is also removed on its own visibility (a phone arrival not yet
 * linked to anyone is `private`). Pure, so it is tested without Firestore. Every read of the core model, by a route,
 * the connector or an agent, goes through this.
 *
 * Records in the Lookup (TSK-117) are left out too, failing closed in this one place: a marked Person or Organization,
 * its links, and its history. Two things are kept, so nothing new is ever hidden:
 *   - an arrival still waiting in the inbox from a marked Person stays, unlinked from them and flagged `in_lookup`. A
 *     person decides it: saving or promoting it is refused until someone restores the sender (lib/core-model/service.ts
 *     ensurePerson); dismissing it is allowed;
 *   - an activity of a Person who stays in the CRM keeps its place on their timeline when the Organization it names is
 *     in the Lookup; only that Organization is unlinked from it.
 *
 * A history entry that names a record the viewer may not see is shown without the name (./history-names.ts).
 */
export function filterViewFor<T extends CoreView>(view: T, viewer: Viewer): T {
  const people = view.people.filter((p) => canSee(p, viewer) && !isInLookup(p))
  const organizations = view.organizations.filter((o) => canSee(o, viewer) && !isInLookup(o))
  const hiddenPeople = new Set(view.people.filter((p) => !canSee(p, viewer)).map((p) => p.id))
  const hiddenOrgs = new Set(view.organizations.filter((o) => !canSee(o, viewer)).map((o) => o.id))
  const hiddenAddresses = new Set(view.people.filter((p) => !canSee(p, viewer)).flatMap((p) => p.emails))
  const lookupPeople = new Set(view.people.filter((p) => canSee(p, viewer) && isInLookup(p)).map((p) => p.id))
  const lookupOrgs = new Set(view.organizations.filter((o) => canSee(o, viewer) && isInLookup(o)).map((o) => o.id))
  const named = namesFor(view, hiddenPeople, hiddenOrgs)
  const activities: T["activities"] = []
  for (const a of view.activities) {
    if (!canSee(a, viewer)) continue
    if (a.person_id && hiddenPeople.has(a.person_id)) continue
    let shown = a
    if (a.organization_id && hiddenOrgs.has(a.organization_id)) {
      // A phone contact back in the inbox after an undo closed the company it had opened stays there, unlinked from it.
      if (a.type !== "google_contact" || !isInboxArrival(a)) continue
      shown = { ...shown, organization_id: undefined }
    }
    if (a.person_id && lookupPeople.has(a.person_id)) {
      // History goes with the Person to the Lookup; a waiting arrival stays in the inbox, unlinked and flagged.
      if (!isInboxArrival(a)) continue
      shown = { ...shown, person_id: undefined, in_lookup: true }
    }
    if (shown.organization_id && lookupOrgs.has(shown.organization_id)) {
      if (!shown.person_id && !shown.in_lookup && !isInboxArrival(shown)) continue
      shown = { ...shown, organization_id: undefined }
    }
    activities.push(named(shown.email ? redactHiddenAddresses(shown, hiddenAddresses) : shown))
  }
  return {
    ...view,
    people,
    organizations,
    affiliations: view.affiliations.filter(
      (a) =>
        !hiddenPeople.has(a.person_id) &&
        !hiddenOrgs.has(a.organization_id) &&
        !lookupPeople.has(a.person_id) &&
        !lookupOrgs.has(a.organization_id),
    ),
    activities,
  }
}

/**
 * The Lookup as a viewer may see it (TSK-117): only the records carrying the mark, under the same visibility rules as
 * the CRM, so the founder's personal entries are his alone. `affiliations` are the links that touch a Lookup record
 * and whose other end the viewer may see; a link may name a CRM record that is not in this view (look it up in the
 * CRM view). `activities` are the Lookup records' own history.
 */
export function lookupViewFor<T extends CoreView>(view: T, viewer: Viewer): T {
  const people = view.people.filter((p) => canSee(p, viewer) && isInLookup(p))
  const organizations = view.organizations.filter((o) => canSee(o, viewer) && isInLookup(o))
  const lookupPeople = new Set(people.map((p) => p.id))
  const lookupOrgs = new Set(organizations.map((o) => o.id))
  const hiddenPeople = new Set(view.people.filter((p) => !canSee(p, viewer)).map((p) => p.id))
  const hiddenOrgs = new Set(view.organizations.filter((o) => !canSee(o, viewer)).map((o) => o.id))
  const hiddenAddresses = new Set(view.people.filter((p) => !canSee(p, viewer)).flatMap((p) => p.emails))
  const named = namesFor(view, hiddenPeople, hiddenOrgs)
  return {
    ...view,
    people,
    organizations,
    affiliations: view.affiliations.filter(
      (a) =>
        (lookupPeople.has(a.person_id) || lookupOrgs.has(a.organization_id)) &&
        !hiddenPeople.has(a.person_id) &&
        !hiddenOrgs.has(a.organization_id),
    ),
    activities: view.activities
      .filter(
        (a) =>
          canSee(a, viewer) &&
          ((a.person_id && lookupPeople.has(a.person_id)) || (!a.person_id && a.organization_id && lookupOrgs.has(a.organization_id))) &&
          !(a.organization_id && hiddenOrgs.has(a.organization_id)),
      )
      .map((a) => named(a.email ? redactHiddenAddresses(a, hiddenAddresses) : a)),
  }
}

/**
 * A message's recipient list may name someone the viewer may not see (a broadcast went to many people, one of them a
 * personal contact). Their address is removed from what this viewer is shown; the stored record is unchanged.
 */
function redactHiddenAddresses<A extends CoreView["activities"][number]>(a: A, hidden: Set<string>): A {
  if (!a.email || hidden.size === 0) return a
  const keep = (list: string[]) => list.filter((e) => !hidden.has(e))
  const to = keep(a.email.to)
  const cc = keep(a.email.cc)
  if (to.length === a.email.to.length && cc.length === a.email.cc.length) return a
  return { ...a, email: { ...a.email, to, cc } }
}

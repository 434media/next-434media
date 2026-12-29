// The visibility filter over a whole core view, and the Lookup's. Pure (no Firestore), so it is tested directly
// (lib/__tests__/core-model-personal.test.ts, lib/__tests__/core-model-lookup.test.ts); lib/core-model/read.ts applies
// it to every read.

import type { AdminRole } from "@/lib/session-cookie"
import type { LookupMark, Organization, Person } from "@/types/core-model"
import { isInboxArrival, type CoreView } from "./assemble"
import { isInLookup } from "./lookup-mark"
import { canSee, type VisibilityViewer } from "./visibility"

export interface Viewer extends VisibilityViewer {
  role?: AdminRole | null
  superAdmin?: boolean
  /** The founder (ADMIN_FOUNDER_EMAIL, verified sign-in): the only viewer of `private` records. */
  founder?: boolean
}

/**
 * A contact or company as this viewer may read it. The mark a move to the Lookup leaves keeps the links it ended, for
 * Undo; only the founder reads them, and no screen shows them (TSK-176). `filterViewFor` applies it, and a reply that
 * carries a record straight from the store applies it itself.
 */
export function recordFor<R extends Person | Organization>(record: R, viewer: Viewer): R {
  if (viewer.founder === true || !(record.archived || record.restored_by_run)) return record
  const unlisted = (mark: LookupMark): LookupMark => ({ ...mark, before: { ...mark.before, ended_links: [] } })
  return {
    ...record,
    ...(record.archived ? { archived: unlisted(record.archived) } : {}),
    ...(record.restored_by_run ? { restored_by_run: { ...record.restored_by_run, mark: unlisted(record.restored_by_run.mark) } } : {}),
  }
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
 * A history entry that names a record the viewer may not see is shown without the name (`namesFor`).
 */
export function filterViewFor<T extends CoreView>(view: T, viewer: Viewer): T {
  const people = view.people.filter((p) => canSee(p, viewer) && !isInLookup(p)).map((p) => recordFor(p, viewer))
  const organizations = view.organizations.filter((o) => canSee(o, viewer) && !isInLookup(o)).map((o) => recordFor(o, viewer))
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

// ── Names inside stored history (TSK-176) ───────────────────────────────────────────────────────────────────────
// An entry on a contact can name a company, and one on a company can name a contact, in its text rather than by a link,
// so hiding the record alone leaves its name behind. The name is left out when the entry is read; the stored entry is
// never changed.

type Entry = CoreView["activities"][number]

const A_COMPANY = "a company"
const A_CONTACT = "a contact"

const CLEARED_BEFORE = "Domain cleared: it came from "
const CLEARED_MIDDLE = "'s email, and "
const CLEARED_AFTER = " moved to another organization"

/** The entry on a company whose website came from a contact who moved (./edit.ts writes it; `clearedText` reads it). */
export const domainClearedSummary = (who: string = A_CONTACT) => `${CLEARED_BEFORE}${who}${CLEARED_MIDDLE}${who}${CLEARED_AFTER}`

/** "Acme (works_at)" as it is, or "a company (works_at)" when Acme is not a name this viewer may see. */
function linkText(value: unknown, companies: Set<string>): unknown {
  if (typeof value !== "string") return value
  const role = value.lastIndexOf(" (")
  if (role < 0) return A_COMPANY
  return companies.has(value.slice(0, role)) ? value : `${A_COMPANY}${value.slice(role)}`
}

function clearedText(summary: string, contacts: Set<string>): string {
  const end = summary.indexOf(CLEARED_MIDDLE)
  if (end > 0 && contacts.has(summary.slice(CLEARED_BEFORE.length, end))) return summary
  const after = summary.lastIndexOf(CLEARED_AFTER)
  return domainClearedSummary() + (after < 0 ? "" : summary.slice(after + CLEARED_AFTER.length))
}

/**
 * What a history entry says to a viewer. A name is kept only when it belongs to a record they may see, now or before it
 * was renamed; any other name could be a hidden record's, so it is left out. With nothing hidden from them, every entry
 * is returned as it is.
 */
function namesFor(view: CoreView, hiddenPeople: Set<string>, hiddenOrgs: Set<string>): <A extends Entry>(a: A) => A {
  if (!hiddenPeople.size && !hiddenOrgs.size) return (a) => a
  const contacts = new Set(view.people.filter((p) => !hiddenPeople.has(p.id)).map((p) => p.name))
  const seen = new Map(view.organizations.filter((o) => !hiddenOrgs.has(o.id)).map((o) => [o.id, o]))
  const companies = new Set([A_COMPANY, ...[...seen.values()].map((o) => o.name)])
  for (const a of view.activities) {
    if (a.type !== "record_edit" || !a.organization_id || !seen.has(a.organization_id)) continue
    for (const c of a.change ?? []) if (c.field === "name") for (const v of [c.before, c.after]) if (typeof v === "string") companies.add(v)
  }
  return (a) => {
    if (a.type !== "record_edit") return a
    if (hiddenPeople.size && a.summary?.startsWith(CLEARED_BEFORE)) return { ...a, summary: clearedText(a.summary, contacts) }
    if (!hiddenOrgs.size || !a.change?.some((c) => c.field === "link_ended" || c.field === "link_added")) return a
    return {
      ...a,
      change: a.change.map((c) =>
        c.field === "link_ended" || c.field === "link_added" ? { ...c, before: linkText(c.before, companies), after: linkText(c.after, companies) } : c,
      ),
    }
  }
}

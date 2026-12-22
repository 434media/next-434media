// Records read from the old lists and the Lookup (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The
// Lookup" and "How today's collections map in"). `leads`, `crm_clients`, contact forms and AIM are read, never written, so
// a record read from one has nowhere to carry the Lookup mark. Moving it does what editing it already does
// (./edit.ts): save a stored copy that replaces it (`supersedes`), then mark the copy. Restore, Undo, the Lookup's search
// and the outreach wall then work on it as on any other record. The old row is left as it was.
//
// Pure apart from the CoreStore it is given, so tested without Firestore (lib/__tests__/core-model-lookup.test.ts).

import type { ClientRecord } from "@/types/crm-types"
import type { Organization, Person } from "@/types/core-model"
import { adaptClient, adaptedOrganizationId } from "./adapters"
import type { CoreView } from "./assemble"
import { savePerson } from "./edit"
import { isInLookup } from "./lookup-mark"
import type { CoreStore } from "./service"

/** `added_by` on a saved copy with none of its own. Reads as added by an import, so a later cleanup asks for a real tie. */
export const OLD_LIST_ADDED_BY = "old-list-import"

/**
 * Every read-time id an Organization was read under. Several old rows fold into one company (by domain, else by name),
 * and a company in the Lookup is never matched by name, so a copy naming only the id shown would let the other rows
 * bring the company back.
 */
export function oldOrganizationIds(o: Pick<Organization, "id" | "name" | "domain" | "legacy_refs" | "read_only">): string[] {
  const ids = new Set<string>(o.read_only ? [o.id] : [])
  for (const ref of o.legacy_refs) {
    if (ref.collection === "crm_clients") ids.add(`client:${ref.id}`)
    else {
      if (o.domain) ids.add(adaptedOrganizationId(o.domain, o.name))
      ids.add(adaptedOrganizationId("", o.name))
    }
  }
  return Array.from(ids)
}

/** Save a stored copy of a Person read from an old list, with their links. The emails are claimed (409 if held). */
export async function saveOldPerson(store: CoreStore, view: CoreView, person: Person, actor: string, runId?: string): Promise<Person> {
  return savePerson(store, view, { ...person, added_by: person.added_by ?? OLD_LIST_ADDED_BY, saved_by_run: runId }, { actor })
}

/** Save a stored copy of an Organization read from an old list. Its domain is claimed (409 if held). */
export async function saveOldOrganization(store: CoreStore, o: Organization, runId?: string): Promise<Organization> {
  return store.createOrganization({
    name: o.name,
    domain: o.domain,
    roles: o.roles,
    industry: o.industry,
    location: o.location,
    employee_count: o.employee_count,
    annual_revenue: o.annual_revenue,
    visibility: o.visibility,
    legacy_refs: o.legacy_refs,
    supersedes: oldOrganizationIds(o),
    saved_by_run: runId,
  })
}

/**
 * The client rows whose people are all in the Lookup (or, for a row with no person on it, whose company is). The lists
 * that read `crm_clients` directly leave them out, so a contact moved to the Lookup does not stay on the Clients tab. An
 * opportunity, a row an opportunity belongs to, and an active client always show.
 */
export function clientRowsInLookup(clients: ClientRecord[], people: Person[], organizations: Organization[]): Set<string> {
  const goneIds = new Set<string>()
  const goneEmails = new Set<string>()
  const goneDomains = new Set<string>()
  for (const p of people) {
    if (p.merged_into || !isInLookup(p)) continue
    for (const id of p.supersedes ?? []) goneIds.add(id)
    for (const e of p.emails) goneEmails.add(e)
  }
  for (const o of organizations) {
    if (o.merged_into || !isInLookup(o)) continue
    for (const id of o.supersedes ?? []) goneIds.add(id)
    if (o.domain) goneDomains.add(o.domain)
  }
  const parents = new Set(clients.map((c) => (c.is_opportunity ? c.client_id : undefined)).filter(Boolean))
  const hidden = new Set<string>()
  for (const c of clients) {
    if (c.is_opportunity || c.status === "active" || parents.has(c.id)) continue
    const read = adaptClient(c)
    const gone = read.people.length
      ? read.people.every((p) => goneIds.has(p.id) || p.emails.some((e) => goneEmails.has(e)))
      : read.organizations.length > 0 && read.organizations.every((o) => goneIds.has(o.id) || (!!o.domain && goneDomains.has(o.domain)))
    if (gone) hidden.add(c.id)
  }
  return hidden
}

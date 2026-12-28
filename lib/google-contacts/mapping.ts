// Google People API person → the Person's address book (lib/core-model/address-book.ts). Pure.
//
// Field names follow https://developers.google.com/people/api/rest/v1/people (read 2026-11-13). What comes over is the
// name, emails and phones as lists, the job title and the labels (contact group memberships), and nothing else: birthdays,
// addresses, relations, notes, the company field and the rest stay on the phone (the founder's rule of 2026-12-28,
// `businessDetailsOnly` in lib/core-model/address-book.ts).

import type { ActivityContact, AddressBook, Relationship } from "@/types/core-model"
import { businessDetailsOnly, emptyAddressBook, normalizeAddressBook } from "@/lib/core-model/address-book"
import { normalizeEmail } from "@/lib/core-model/identity"

/**
 * Every field asked for on a list. It still names fields that are dropped on arrival, on purpose: with a sync token, "all
 * other request parameters must match the first call" (people.connections.list, read 2026-12-28), so a shorter list would
 * stop the running sync. What is dropped is never stored or logged.
 */
export const PERSON_FIELDS = [
  "names",
  "nicknames",
  "emailAddresses",
  "phoneNumbers",
  "addresses",
  "birthdays",
  "events",
  "urls",
  "relations",
  "userDefined",
  "biographies",
  "memberships",
  "photos",
  "organizations",
  "metadata",
].join(",")

/** The label that makes an arrival `business` (spec, "How a person gets in"). Matched without case. */
export const BUSINESS_LABEL = "Business"

// The People API's person, only as far as this module reads it.
type Obj = Record<string, unknown>
export interface GooglePerson {
  resourceName?: string
  etag?: string
  metadata?: { deleted?: boolean; sources?: Array<{ type?: string; id?: string; etag?: string; updateTime?: string }> }
  [field: string]: unknown
}

const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x): x is Obj => Boolean(x) && typeof x === "object") : [])
const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
/** Google's `type`: a canonical one ("home", "work") or the custom label the founder typed. */
const typeOf = (x: Obj) => s(x.type)

export interface MappedContact {
  resource_name: string
  etag: string
  update_time?: string
  contact_source?: { id: string; etag: string }
  deleted: boolean
  book: AddressBook
  /** Contact group resource names, as Google lists them on the contact. */
  groups: string[]
}

/** The update time and source Google reports for the contact itself. */
function contactSource(p: GooglePerson) {
  const sources = p.metadata?.sources ?? []
  return sources.find((x) => x.type === "CONTACT") ?? sources[0]
}

/**
 * A People API person as the address book, under the rule. `groupNames` maps contact group resource names to their names, so
 * labels carry the name the founder sees ("Business"), not an id.
 */
export function fromGooglePerson(p: GooglePerson, groupNames: ReadonlyMap<string, string>): MappedContact {
  const src = contactSource(p)
  const groups = arr(p.memberships)
    .map((m) => s((m.contactGroupMembership as Obj | undefined)?.contactGroupResourceName))
    .filter((g): g is string => Boolean(g))
  const name = arr(p.names)[0] ?? {}
  const book = normalizeAddressBook({
    name: { given: name.givenName, family: name.familyName, middle: name.middleName, prefix: name.honorificPrefix, suffix: name.honorificSuffix },
    emails: arr(p.emailAddresses).map((e) => ({ value: e.value, type: typeOf(e) })),
    phones: arr(p.phoneNumbers).map((e) => ({ value: e.value, type: typeOf(e) })),
    labels: groups.map((g) => groupNames.get(g)).filter(Boolean),
    organizations: arr(p.organizations).map((o) => ({ title: o.title })),
  })
  // A name that only exists unstructured ("Mom") is kept as the given name, so it is not lost.
  if (!book.name.given && !book.name.family && s(name.unstructuredName)) book.name.given = s(name.unstructuredName)
  return {
    resource_name: String(p.resourceName ?? ""),
    etag: String(p.etag ?? ""),
    update_time: s(src?.updateTime),
    contact_source: src?.id ? { id: String(src.id), etag: String(src.etag ?? "") } : undefined,
    deleted: p.metadata?.deleted === true,
    book: p.metadata?.deleted ? emptyAddressBook() : businessDetailsOnly(book),
    groups,
  }
}

/** Business when the contact carries the "Business" label; otherwise personal (fails safe: hidden, never shown). */
export function relationshipFromLabels(labels: string[]): Relationship {
  return labels.some((l) => l.trim().toLowerCase() === BUSINESS_LABEL.toLowerCase()) ? "business" : "personal"
}

/** Who an arrival is, as the inbox and the matching rules read it. No company: the phone's own field never names one. */
export function contactFromBook(book: AddressBook, displayName: string): ActivityContact {
  return {
    name: displayName || undefined,
    email: normalizeEmail(book.emails[0]?.value) || undefined,
    phone: book.phones[0]?.value,
    title: book.organizations.find((o) => o.title)?.title,
  }
}

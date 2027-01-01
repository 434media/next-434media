// The address book on a Person: the copy the Google Contacts sync kept of a contact. The sync is gone (TSK-217) and nothing
// writes a new one; those in the CRM were cleared on 2027-01-01. An old record may still hold one.
//
// What the CRM may keep of one is the founder's rule of 2026-12-28: "The only thing that should be in the CRM is a phone
// number a name the company and email address", with business details that are plainly relevant. So: the name, emails,
// phones, job title and labels (`businessDetailsOnly`). The company is the Person's linked Organization, never the phone's
// company field, which he uses for private notes. A record stored before the rule may still hold more; ./contact-trim.ts
// takes it out.
//
// Pure: no Firestore, no network. Tested in lib/__tests__/core-model-contact-trim.test.ts and core-model-personal.test.ts.

import type { AddressBook, Person } from "@/types/core-model"
import { normalizeEmail, splitName } from "./identity"

export function emptyAddressBook(): AddressBook {
  return {
    name: {},
    nicknames: [],
    emails: [],
    phones: [],
    addresses: [],
    events: [],
    urls: [],
    relations: [],
    custom_fields: [],
    labels: [],
    organizations: [],
  }
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const list = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object") : []

function date(v: unknown) {
  const d = (v && typeof v === "object" ? v : {}) as Record<string, unknown>
  return { year: num(d.year), month: num(d.month), day: num(d.day) }
}

/** Read a stored (or mapped) address book defensively. */
export function normalizeAddressBook(raw: unknown): AddressBook {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const n = (r.name && typeof r.name === "object" ? r.name : {}) as Record<string, unknown>
  const b = r.birthday && typeof r.birthday === "object" ? (r.birthday as Record<string, unknown>) : null
  return {
    name: { given: str(n.given), family: str(n.family), middle: str(n.middle), prefix: str(n.prefix), suffix: str(n.suffix) },
    nicknames: Array.isArray(r.nicknames) ? r.nicknames.map(str).filter((x): x is string => Boolean(x)) : [],
    emails: list(r.emails).map((e) => ({ value: str(e.value) ?? "", type: str(e.type) })).filter((e) => e.value),
    phones: list(r.phones).map((p) => ({ value: str(p.value) ?? "", type: str(p.type) })).filter((p) => p.value),
    addresses: list(r.addresses).map((a) => ({
      formatted: str(a.formatted),
      street: str(a.street),
      extended: str(a.extended),
      po_box: str(a.po_box),
      city: str(a.city),
      region: str(a.region),
      postal_code: str(a.postal_code),
      country: str(a.country),
      country_code: str(a.country_code),
      type: str(a.type),
    })),
    birthday: b ? { ...date(b), text: str(b.text) } : undefined,
    events: list(r.events).map((e) => ({ date: date(e.date), type: str(e.type) })),
    urls: list(r.urls).map((u) => ({ value: str(u.value) ?? "", type: str(u.type) })).filter((u) => u.value),
    relations: list(r.relations).map((x) => ({ person: str(x.person) ?? "", type: str(x.type) })).filter((x) => x.person),
    custom_fields: list(r.custom_fields).map((c) => ({ key: str(c.key) ?? "", value: str(c.value) ?? "" })).filter((c) => c.key),
    notes: str(r.notes),
    labels: Array.isArray(r.labels) ? r.labels.map(str).filter((x): x is string => Boolean(x)) : [],
    photo_url: str(r.photo_url),
    organizations: list(r.organizations).map((o) => ({ name: str(o.name), title: str(o.title), department: str(o.department) })),
  }
}

/**
 * The details of a Google contact the CRM does not hold. `company` and `department` are the phone's own company fields,
 * inside `organizations`; the job title beside them is kept.
 */
export const PERSONAL_DETAILS = [
  "nicknames",
  "addresses",
  "birthday",
  "events",
  "urls",
  "relations",
  "custom_fields",
  "notes",
  "photo_url",
  "company",
  "department",
] as const
export type PersonalDetail = (typeof PERSONAL_DETAILS)[number]

const titlesOf = (organizations: AddressBook["organizations"]) => organizations.filter((o) => o.title).map((o) => ({ title: o.title }))

/** The one rule: the part of a Google contact the CRM may hold. */
export function businessDetailsOnly(book: AddressBook): AddressBook {
  return {
    ...emptyAddressBook(),
    name: book.name,
    emails: book.emails,
    phones: book.phones,
    labels: book.labels,
    organizations: titlesOf(book.organizations),
  }
}

/** Which details a stored book still holds that the rule leaves out, by name. Never their values. */
export function personalDetailsIn(book: AddressBook | undefined): PersonalDetail[] {
  if (!book) return []
  return PERSONAL_DETAILS.filter((d) => {
    if (d === "company") return book.organizations.some((o) => o.name)
    if (d === "department") return book.organizations.some((o) => o.department)
    const v = book[d]
    return Array.isArray(v) ? v.length > 0 : Boolean(v)
  })
}

/** The display name Google would show, built from the structured parts. */
export function bookDisplayName(book: AddressBook): string {
  const n = book.name
  return [n.prefix, n.given, n.middle, n.family, n.suffix].filter(Boolean).join(" ").trim()
}

/**
 * Apply a person's edit in the CRM to the Person's address book, so a copy still stored never shows an older value. Only the
 * fields both hold: name, emails, phones and title. An email or phone that is kept keeps its Google type.
 */
export function applyPersonEditToBook(
  book: AddressBook,
  patch: Partial<Pick<Person, "name" | "emails" | "phones" | "title">>,
): AddressBook {
  const next: AddressBook = { ...book }
  if (patch.name !== undefined && patch.name !== bookDisplayName(book)) {
    const { firstName, lastName } = splitName(patch.name)
    next.name = { given: firstName || undefined, family: lastName || undefined }
  }
  if (patch.emails !== undefined) {
    const typeOf = new Map(book.emails.map((e) => [normalizeEmail(e.value), e.type]))
    next.emails = patch.emails.map((value) => ({ value, type: typeOf.get(normalizeEmail(value)) }))
  }
  if (patch.phones !== undefined) {
    const typeOf = new Map(book.phones.map((p) => [p.value, p.type]))
    next.phones = patch.phones.map((value) => ({ value, type: typeOf.get(value) }))
  }
  if ("title" in patch) {
    const [first, ...rest] = book.organizations
    next.organizations = [{ ...(first ?? {}), title: patch.title || undefined }, ...rest]
  }
  return next
}

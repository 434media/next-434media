// The address book on a Person: what the CRM keeps of their Google contact, and the one rule for two copies of it: **the
// latest edit wins** (founder, 2026-11-13).
//
// What it keeps is the founder's rule of 2026-12-28: "The only thing that should be in the CRM is a phone number a name
// the company and email address", with business details that are plainly relevant. So: the name, emails, phones, job
// title and labels (`businessDetailsOnly`). The company is the Person's linked Organization, never the phone's company
// field, which he uses for private notes. Everything else stays on his phone. Records stored before the rule may still
// hold more: nothing here compares, logs or returns it, a sync leaves it as it is (`keepStoredDetails`), and
// ./contact-trim.ts takes it out.
//
// Who changed what is decided field by field against the snapshot, the copy as Google last held it:
//   - changed only in the CRM     → the CRM value stays (nothing is written to the phone);
//   - changed only in Google      → Google's value is taken;
//   - changed in both, the same   → nothing to do;
//   - changed in both, differently→ the later edit wins: Google's update time against the CRM's edit time.
// Whatever is overwritten is returned as a change, and the caller keeps it in the Person's activity history, so
// nothing is lost and it can be put back. There is no conflict inbox. Labels are Google's alone.
//
// Pure: no Firestore, no network. Tested in lib/__tests__/core-model-personal.test.ts.

import type { AddressBook, AddressBookField, Person } from "@/types/core-model"
import { ADDRESS_BOOK_FIELDS } from "@/types/core-model"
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

/**
 * `next` (already under the rule), with whatever an older stored book holds beside it left exactly as it is. A sync brings
 * no personal detail over and takes none away: a record in the Lookup is not changed by the rule, and one in the CRM is
 * trimmed by ./contact-trim.ts, which has to see the phone's note to tell it from one typed here, and logs what it took.
 */
export function keepStoredDetails(stored: AddressBook | undefined, next: AddressBook): AddressBook {
  if (!stored || !personalDetailsIn(stored).length) return next
  const phoneFields = stored.organizations.filter((o) => o.name || o.department).map(({ name, department }) => ({ name, department }))
  return {
    ...stored,
    name: next.name,
    emails: next.emails,
    phones: next.phones,
    labels: next.labels,
    organizations: same(titlesOf(stored.organizations), next.organizations) ? stored.organizations : [...next.organizations, ...phoneFields],
  }
}

/** A stable comparison: key order and `undefined` members never make two equal values differ. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k]
      if (x !== undefined && x !== null && x !== "") out[k] = canonical(x)
    }
    return out
  }
  return v ?? null
}
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

export interface FieldChange {
  field: string
  /** The value that was replaced. Kept in the activity history so it can be put back. */
  before: unknown
  after: unknown
  winner: "crm" | "google"
}

export interface MergeResult {
  /** The address book the Person should now hold, under the rule. */
  book: AddressBook
  /** Every value that was overwritten, for the activity history. */
  changes: FieldChange[]
}

const ms = (iso?: string) => {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : 0
}

/**
 * Latest edit wins, field by field. `crmEditedAt` is when a person last edited an address-book field in the CRM;
 * `googleUpdatedAt` is Google's update time for the contact. A tie goes to Google, the copy on the phone.
 *
 * All three copies are put under the rule first. Otherwise a stored copy from before it, met by a trimmed one, would read
 * as every personal detail deleted on the phone, and the old values would be written to the history.
 */
export function mergeLatestEditWins(input: {
  crm: AddressBook
  snapshot: AddressBook
  google: AddressBook
  crmEditedAt?: string
  googleUpdatedAt?: string
}): MergeResult {
  const crm = businessDetailsOnly(input.crm)
  const snapshot = businessDetailsOnly(input.snapshot)
  const google = businessDetailsOnly(input.google)
  const book: AddressBook = { ...crm, labels: google.labels }
  const changes: FieldChange[] = []
  const googleLater = ms(input.googleUpdatedAt) >= ms(input.crmEditedAt)
  const set = <F extends AddressBookField>(f: F, v: AddressBook[F]) => {
    ;(book as unknown as Record<string, unknown>)[f] = v
  }
  for (const f of ADDRESS_BOOK_FIELDS) {
    const crmChanged = !same(crm[f], snapshot[f])
    const googleChanged = !same(google[f], snapshot[f])
    if (!googleChanged) continue
    if (!crmChanged || same(crm[f], google[f])) {
      if (!same(crm[f], google[f])) changes.push({ field: f, before: crm[f] ?? null, after: google[f] ?? null, winner: "google" })
      set(f, google[f])
      continue
    }
    if (googleLater) {
      changes.push({ field: f, before: crm[f] ?? null, after: google[f] ?? null, winner: "google" })
      set(f, google[f])
    } else {
      changes.push({ field: f, before: google[f] ?? null, after: crm[f] ?? null, winner: "crm" })
    }
  }
  return { book, changes }
}

/** The display name Google would show, built from the structured parts. */
export function bookDisplayName(book: AddressBook): string {
  const n = book.name
  return [n.prefix, n.given, n.middle, n.family, n.suffix].filter(Boolean).join(" ").trim()
}

/**
 * The Person's own fields as the address book gives them: the name, emails and phones as lists, and the job title. Never
 * the notes: a Person's `notes` are typed in the CRM. A contact saved with no name is called by its email or phone; its
 * nickname and company field are not the CRM's to show.
 */
export function personFieldsFromBook(book: AddressBook): Pick<Person, "name" | "emails" | "phones" | "title"> {
  return {
    name: bookDisplayName(book) || normalizeEmail(book.emails[0]?.value) || book.phones[0]?.value || "",
    emails: Array.from(new Set(book.emails.map((e) => normalizeEmail(e.value)).filter(Boolean))),
    phones: book.phones.map((p) => p.value),
    title: book.organizations.find((o) => o.title)?.title,
  }
}

/**
 * Apply a person's edit in the CRM to the Person's address book, so the next change on the phone is merged against it.
 * Only the fields both sides hold: name, emails, phones and title. An email or phone that is kept keeps its Google type.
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

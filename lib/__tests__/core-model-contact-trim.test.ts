/**
 * Offline. Contacts keep only business details (the founder's rule of 2026-12-28): the rule itself, the trim of what the
 * phone import stored before it (lib/core-model/contact-trim.ts), on invented people. The trim runs the real
 * Firestore code against an in-memory database.
 *   1. the rule keeps the name, emails, phones, job title and labels, and names what it leaves out;
 *   2. the trim takes the details out of the record, the sync's copy, the notes and the history, and its own entry names
 *      fields, never values; a second run writes nothing;
 *   3. a note typed in the CRM stays, whatever copies of it the address book holds;
 *   4. a merged-away record is trimmed by its id; one in the Lookup is trimmed as it is restored;
 *   5. a failure part-way leaves the person as they were.
 *
 * Run: tsx --test lib/__tests__/core-model-contact-trim.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import type { Activity, AddressBook, Person } from "../../types/core-model"
import { businessDetailsOnly, normalizeAddressBook, PERSONAL_DETAILS, personalDetailsIn } from "../core-model/address-book"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"

const load = createRequire(__filename)
const memory = installMemoryFirestore(load)
const FOUNDER = "founder@example.test"

console.log = () => {}
console.warn = () => {}

const { trimContact, PHONE_COMPANY_NOTE } = load("../core-model/contact-trim") as typeof import("../core-model/contact-trim")
const { restoreFromLookup } = load("../core-model/lookup-move") as typeof import("../core-model/lookup-move")
const { firestoreCoreStore: store } = load("../core-model/firestore-store") as typeof import("../core-model/firestore-store")
const { invalidatePeople } = load("../firestore-people") as typeof import("../firestore-people")
const { invalidateActivities } = load("../firestore-activities") as typeof import("../firestore-activities")

const AT = "2026-01-10T15:00:00.000Z"

/** Every detail the rule leaves out, each with a value nothing else here holds. */
const SECRET = {
  nickname: "Secret-Nickname",
  street: "Secret-Street",
  birthday: "Secret-Birthday",
  event: "Secret-Event",
  url: "https://secret-site.test",
  relation: "Secret-Relation",
  custom: "Secret-Custom",
  note: "Secret-Note from the phone",
  photo: "https://secret-photo.test/a.jpg",
  company: "Secret-Company text",
  department: "Secret-Department",
}
const book = (over: Record<string, unknown> = {}): AddressBook =>
  normalizeAddressBook({
    name: { given: "Nia", family: "Sample" },
    nicknames: [SECRET.nickname],
    emails: [{ value: "nia@studio-example.test", type: "work" }],
    phones: [{ value: "210-555-0100", type: "mobile" }],
    addresses: [{ street: SECRET.street }],
    birthday: { month: 4, day: 2, text: SECRET.birthday },
    events: [{ date: { month: 6, day: 1 }, type: SECRET.event }],
    urls: [{ value: SECRET.url }],
    relations: [{ person: SECRET.relation, type: "spouse" }],
    custom_fields: [{ key: "Met at", value: SECRET.custom }],
    notes: SECRET.note,
    labels: ["Business"],
    photo_url: SECRET.photo,
    organizations: [{ name: SECRET.company, title: "Producer", department: SECRET.department }],
    ...over,
  })
const KEPT = normalizeAddressBook(businessDetailsOnly(book()))

const google = (snapshot: AddressBook) => ({ resource_name: "people/c1", etag: "e1", snapshot, synced_at: AT })
const person = (over: Partial<Person> = {}) => ({
  name: "Nia Sample",
  emails: ["nia@studio-example.test"],
  phones: ["210-555-0100"],
  title: "Producer",
  notes: SECRET.note,
  lifecycle_stage: "contact",
  roles: [],
  source: "google_contacts",
  relationship: "business",
  visibility: "business",
  address_book: book(),
  google: google(book()),
  created_at: AT,
  updated_at: AT,
  ...over,
})
const activity = (over: Partial<Activity>) => ({
  type: "record_edit",
  source: "manual",
  occurred_at: AT,
  contact: { name: "Nia Sample" },
  person_id: "nia",
  visibility: "business",
  created_at: AT,
  ...over,
})
/** The history the import, the sync, a Cleanup move and an edit left on Nia. */
const HISTORY: Record<string, Partial<Activity>> = {
  arrival: { type: "google_contact", source: "google_contacts", contact: { name: "Nia Sample", company: SECRET.company, title: "Producer" }, body: SECRET.note },
  sync: {
    type: "address_book_change",
    source: "google_contacts",
    change: [
      { field: "phones", before: [{ value: "210-555-0188" }], after: [{ value: "210-555-0100" }], winner: "google" },
      { field: "birthday", before: { text: SECRET.birthday }, after: null, winner: "google" },
      { field: "notes", before: "Secret-Older note", after: SECRET.note, winner: "google" },
      { field: "organizations", before: [{ name: SECRET.company, title: "Intern" }], after: [{ name: SECRET.company }], winner: "google" },
    ],
  },
  cleanup: { type: "note", summary: PHONE_COMPANY_NOTE, body: SECRET.company },
  talk: { type: "note", summary: "Called about the June shoot", body: "Wants two cameras." },
  edit: { change: [{ field: "title", before: "Intern", after: "Producer", winner: "crm" }] },
}

let db: MemoryFirestore
function seed(people: Record<string, object>, history: Record<string, Partial<Activity>> = {}) {
  db = memory.reset()
  for (const [id, p] of Object.entries(people)) db.docs.set(`crm_people/${id}`, p as Record<string, unknown>)
  for (const [id, a] of Object.entries(history)) db.docs.set(`crm_activities/${id}`, activity(a) as Record<string, unknown>)
  invalidatePeople()
  invalidateActivities()
}
const doc = (id: string) => db.all("crm_people").get(id) as unknown as Person
const entry = (id: string) => db.all("crm_activities").get(id) as unknown as Activity
const added = (known: string[]) => [...db.all("crm_activities")].filter(([id]) => !known.includes(id))
const everything = () => JSON.stringify([...db.docs])
const trim = (id: string) => trimContact(store, { id, actor: FOUNDER, at: AT })
const noSecrets = (text: string, where: string) => {
  assert.ok(!/secret/i.test(text), `${where} holds a personal value: ${/.{0,30}secret.{0,30}/i.exec(text)?.[0]}`)
}

// ── 1. The rule ──────────────────────────────────────────────────────────────────────────────────────────────────

test("the rule: a contact keeps the name, emails, phones, job title and labels, and nothing else", () => {
  assert.deepEqual(personalDetailsIn(book()), [...PERSONAL_DETAILS], "the example holds every detail")
  assert.deepEqual(KEPT.name, book().name)
  assert.deepEqual(KEPT.emails, [{ value: "nia@studio-example.test", type: "work" }])
  assert.deepEqual(KEPT.phones, [{ value: "210-555-0100", type: "mobile" }])
  assert.deepEqual(businessDetailsOnly(book()).organizations, [{ title: "Producer" }])
  assert.deepEqual(KEPT.labels, ["Business"])
  assert.deepEqual(personalDetailsIn(KEPT), [])
  noSecrets(JSON.stringify(KEPT), "the trimmed book")
  assert.deepEqual(normalizeAddressBook(businessDetailsOnly(KEPT)), KEPT)
  assert.deepEqual(businessDetailsOnly(book({ organizations: [{ name: SECRET.company }] })).organizations, [], "a company with no title leaves nothing")
})

// ── 2. The trim ──────────────────────────────────────────────────────────────────────────────────────────────────

test("the trim: the record, the sync's copy, the note and the history lose every personal value", async () => {
  seed({ nia: person() }, HISTORY)
  const r = await trim("nia")
  assert.deepEqual([r?.removed, r?.activities.length], [[...PERSONAL_DETAILS], 3])
  noSecrets(everything(), "the database")

  const nia = doc("nia")
  assert.deepEqual(normalizeAddressBook(nia.address_book), KEPT)
  assert.deepEqual(normalizeAddressBook(nia.google?.snapshot), KEPT)
  assert.equal(nia.google?.resource_name, "people/c1", "still linked to the phone's contact")
  assert.equal(nia.notes ?? null, null)
  for (const k of ["name", "emails", "phones", "title"] as const) assert.deepEqual(nia[k], person()[k], k)

  // Every entry is still there, with the field named and the business values kept.
  assert.deepEqual(entry("arrival").contact, { name: "Nia Sample", title: "Producer" })
  assert.deepEqual(entry("sync").change, [
    { field: "phones", before: [{ value: "210-555-0188" }], after: [{ value: "210-555-0100" }], winner: "google" },
    { field: "birthday", before: null, after: null, winner: "google" },
    { field: "notes", before: null, after: null, winner: "google" },
    { field: "organizations", before: [{ title: "Intern" }], after: null, winner: "google" },
  ])
  assert.equal(entry("cleanup").summary, PHONE_COMPANY_NOTE)
  assert.equal(entry("talk").body, "Wants two cameras.", "a note someone typed stays")
  assert.deepEqual(entry("edit").change, HISTORY.edit.change)
})

test("the trim: one history entry names the fields, never a value, and does not reach the inbox", async () => {
  seed({ nia: person() }, HISTORY)
  await trim("nia")
  const news = added(Object.keys(HISTORY))
  assert.equal(news.length, 1)
  const [id, a] = news[0] as unknown as [string, Activity]
  assert.equal(a.type, "record_edit")
  assert.equal(a.person_id, "nia")
  assert.equal(a.created_by, FOUNDER)
  assert.equal(a.summary, "Personal details from the phone removed: nicknames, addresses, birthday, dates, websites, related people, custom fields, phone note, photo, phone company field, department.")
  assert.equal(a.change, undefined)
  assert.equal(db.all("crm_activity_triage").get(id)?.decision, "save")
})

test("the trim: running it again writes nothing", async () => {
  seed({ nia: person() }, HISTORY)
  await trim("nia")
  const before = everything()
  assert.equal(await trim("nia"), null)
  assert.equal(everything(), before)
})

// ── 3. A note typed in the CRM ───────────────────────────────────────────────────────────────────────────────────

test("a note typed in the CRM stays, though an old edit copied it into the address book", async () => {
  const typed = "Signed the June contract."
  const edit: Partial<Activity> = { change: [{ field: "notes", before: SECRET.note, after: typed, winner: "crm" }] }
  seed({ nia: person({ notes: typed, address_book: book({ notes: typed }) }) }, { edit })
  assert.ok(await trim("nia"))
  assert.equal(doc("nia").notes, typed)
  assert.deepEqual(entry("edit").change, [{ field: "notes", before: null, after: typed, winner: "crm" }], "the phone's note it replaced is gone")
  noSecrets(everything(), "the database")
})

test("a note on a person who never came from the phone is left alone, and so is its history", async () => {
  const change = [{ field: "notes", before: "First draft of a note", after: "Met at a trade show.", winner: "crm" as const }]
  seed({ nia: person({ source: "manual", notes: "Met at a trade show.", address_book: undefined, google: undefined }) }, { edit: { change } })
  const before = everything()
  assert.equal(await trim("nia"), null)
  assert.equal(everything(), before)
})

// ── 4. Merged-away records and the Lookup ────────────────────────────────────────────────────────────────────────

const mark = { at: AT, by: FOUNDER, reason: "not-tied", via: "cleanup", before: { ended_links: [] } } as const

test("a merged-away record is trimmed by its own id; one that is not there is refused", async () => {
  seed({ gone: person({ merged_into: "kept" }), kept: person({ address_book: KEPT, google: google(KEPT), notes: undefined }) })
  assert.ok(await trim("gone"))
  noSecrets(JSON.stringify(doc("gone")), "the merged-away record")
  assert.equal(doc("gone").merged_into, "kept")
  assert.equal(await trim("kept"), null)
  await assert.rejects(trim("nobody"), /Not found/)
})

test("a restore from the Lookup trims the person first, so the details never come back to the CRM", async () => {
  seed({ nia: person({ archived: mark as unknown as Person["archived"] }) }, HISTORY)
  // Stopped after the trim: still in the Lookup, already trimmed, and the next try finishes.
  db.deadFrom = db.writes + 2
  await assert.rejects(restoreFromLookup(store, { kind: "person", id: "nia", actor: FOUNDER, via: "admin", viewer: { role: null, superAdmin: true, founder: true } } as never))
  assert.ok(doc("nia").archived)
  noSecrets(everything(), "the database, still in the Lookup")
  db.deadFrom = 0
  await restoreFromLookup(store, { kind: "person", id: "nia", actor: FOUNDER, via: "admin", viewer: { role: null, superAdmin: true, founder: true } } as never)
  const nia = doc("nia")
  assert.equal(nia.archived ?? null, null)
  assert.deepEqual(normalizeAddressBook(nia.address_book), KEPT)
  noSecrets(everything(), "the database")
  assert.deepEqual(added(Object.keys(HISTORY)).map(([, a]) => String(a.summary).split(":")[0]).sort(), ["Personal details from the phone removed", "Restored from the Removed list"])
})

// ── 5. Together or not at all ────────────────────────────────────────────────────────────────────────────────────

test("a failure leaves the person as they were, and the next try finishes", async () => {
  seed({ nia: person() }, HISTORY)
  const before = everything()
  db.failAt = db.writes + 1
  await assert.rejects(trim("nia"), (e: Error) => (noSecrets(e.message, "the error"), true))
  assert.equal(everything(), before, "nothing half-done")
  assert.ok(await trim("nia"))
  noSecrets(everything(), "the database")
})

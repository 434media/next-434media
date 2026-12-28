/**
 * Offline. Contacts keep only business details (the founder's rule of 2026-12-28): the rule itself, the trim of what the
 * phone import stored before it (lib/core-model/contact-trim.ts), and its route, on invented people. The trim runs the real
 * Firestore code against an in-memory database.
 *   1. the rule keeps the name, emails, phones, job title and labels, and names what it leaves out;
 *   2. the trim takes the details out of the record, the sync's copy, the notes and the history, and its own entry names
 *      fields, never values; a second run writes nothing;
 *   3. a note typed in the CRM stays, whatever copies of it the address book holds;
 *   4. a merged-away record is trimmed by its id; one in the Lookup is left alone until it is restored, and then trimmed;
 *   5. a failure part-way leaves the person as they were;
 *   6. the route: the founder alone; a dry run with no values in it; bad requests refused whole; not while a sync runs.
 * That a sync over an old record logs nothing personal is in google-contacts.test.ts.
 *
 * Run: tsx --test lib/__tests__/core-model-contact-trim.test.ts
 */
import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import type { Activity, AddressBook, Person } from "../../types/core-model"
import type { User } from "../session-cookie"
import { businessDetailsOnly, keepStoredDetails, mergeLatestEditWins, normalizeAddressBook, PERSONAL_DETAILS, personalDetailsIn } from "../core-model/address-book"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"
import { stubModule } from "./helpers/stub-module"

const load = createRequire(__filename)
const memory = installMemoryFirestore(load)
const FOUNDER = "founder@example.test"
process.env.ADMIN_FOUNDER_EMAIL = FOUNDER

let session: User | null = null
const who = (email: string, role = "full_admin", emailVerified = true) => ({ email, name: "Someone", role, emailVerified }) as unknown as User
stubModule(load.resolve("../auth"), { __esModule: true, getSession: async () => session, isCrmSuperAdmin: async () => true })

const logged: string[] = []
console.log = () => {}
console.warn = () => {}
console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "))

const { GET, POST } = load("../../app/api/admin/core/contact-trim/route") as {
  GET: () => Promise<Response>
  POST: (r: Request) => Promise<Response>
}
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
const post = async (body: unknown) => {
  const r = await POST(new Request("https://example.test/api", { method: "POST", body: JSON.stringify(body) }))
  return { status: r.status, body: (await r.json()) as { error?: string; code?: string; data: { results: Record<string, unknown>[]; arrivals_trimmed: number } } }
}
const noSecrets = (text: string, where: string) => {
  assert.ok(!/secret/i.test(text), `${where} holds a personal value: ${/.{0,30}secret.{0,30}/i.exec(text)?.[0]}`)
}

beforeEach(() => {
  session = who(FOUNDER)
  logged.length = 0
})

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

test("the rule: a sync leaves what an old record holds as it is, and adds nothing to a trimmed one", () => {
  const next = { ...KEPT, phones: [{ value: "210-555-0199" }], organizations: [{ title: "Director" }] }
  assert.equal(keepStoredDetails(KEPT, next), next)
  assert.equal(keepStoredDetails(undefined, next), next)
  const kept = keepStoredDetails(book(), next)
  assert.deepEqual(kept.phones, next.phones)
  assert.deepEqual(personalDetailsIn(kept), personalDetailsIn(book()))
  assert.deepEqual(normalizeAddressBook(businessDetailsOnly(kept)), normalizeAddressBook(next), "what the CRM may hold is the new value")
})

test("the rule: whichever copies still hold personal details, a merge neither returns nor logs one", () => {
  const other = book({ nicknames: ["Secret-Other"], notes: "Secret-Other", birthday: undefined, organizations: [{ name: "Secret-Other", title: "Producer" }] })
  for (const crm of [KEPT, book(), other]) for (const snapshot of [KEPT, book(), other]) for (const google of [KEPT, book(), other]) {
    const r = mergeLatestEditWins({ crm, snapshot, google, crmEditedAt: AT, googleUpdatedAt: AT })
    assert.deepEqual(r.changes, [])
    noSecrets(JSON.stringify(r), "the merge")
  }
})

// ── 2. The trim ──────────────────────────────────────────────────────────────────────────────────────────────────

test("the trim: the record, the sync's copy, the note and the history lose every personal value", async () => {
  seed({ nia: person() }, HISTORY)
  const r = await post({ people: [{ id: "nia" }] })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.data.results, [{ id: "nia", status: "trimmed", removed: [...PERSONAL_DETAILS], history_entries: 3 }])
  noSecrets(everything(), "the database")
  noSecrets(JSON.stringify(r.body), "the answer")
  noSecrets(logged.join("\n"), "the log")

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
  await post({ people: [{ id: "nia" }] })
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
  await post({ people: [{ id: "nia", notes: "Prefers mornings for calls.", title: "Executive producer" }] })
  const before = everything()
  for (const again of [{ id: "nia" }, { id: "nia", notes: "Prefers mornings for calls.", title: "Executive producer" }]) {
    const r = await post({ people: [again] })
    assert.deepEqual(r.body.data.results, [{ id: "nia", status: "unchanged" }])
  }
  assert.equal(everything(), before)
})

test("the trim: given notes and a title replace the phone's, and the entry keeps the new text only", async () => {
  seed({ nia: person() }, HISTORY)
  await post({ people: [{ id: "nia", notes: "Prefers mornings for calls.", title: "Executive producer" }] })
  const nia = doc("nia")
  assert.equal(nia.notes, "Prefers mornings for calls.")
  assert.equal(nia.title, "Executive producer")
  assert.deepEqual(nia.address_book?.organizations, [{ title: "Executive producer" }])
  assert.deepEqual(nia.google?.snapshot.organizations, [{ title: "Producer" }], "the phone still says so, and the edit here is later")
  assert.ok(nia.address_book_edited_at)
  const [, a] = added(Object.keys(HISTORY))[0] as unknown as [string, Activity]
  assert.deepEqual(a.change, [
    { field: "notes", before: null, after: "Prefers mornings for calls.", winner: "crm" },
    { field: "title", before: "Producer", after: "Executive producer", winner: "crm" },
  ])
  noSecrets(everything(), "the database")
})

// ── 3. A note typed in the CRM ───────────────────────────────────────────────────────────────────────────────────

test("a note typed in the CRM stays, though an old edit copied it into the address book", async () => {
  const typed = "Signed the June contract."
  const edit: Partial<Activity> = { change: [{ field: "notes", before: SECRET.note, after: typed, winner: "crm" }] }
  seed({ nia: person({ notes: typed, address_book: book({ notes: typed }) }) }, { edit })
  const r = await post({ people: [{ id: "nia" }] })
  assert.equal(r.body.data.results[0].status, "trimmed")
  assert.equal(doc("nia").notes, typed)
  assert.deepEqual(entry("edit").change, [{ field: "notes", before: null, after: typed, winner: "crm" }], "the phone's note it replaced is gone")
  noSecrets(everything(), "the database")
})

test("a note on a person who never came from the phone is left alone, and so is its history", async () => {
  const change = [{ field: "notes", before: "First draft of a note", after: "Met at a trade show.", winner: "crm" as const }]
  seed({ nia: person({ source: "manual", notes: "Met at a trade show.", address_book: undefined, google: undefined }) }, { edit: { change } })
  const before = everything()
  assert.equal((await post({ people: [{ id: "nia" }] })).body.data.results[0].status, "unchanged")
  assert.equal(everything(), before)
})

// ── 4. Merged-away records and the Lookup ────────────────────────────────────────────────────────────────────────

const mark = { at: AT, by: FOUNDER, reason: "not-tied", via: "cleanup", before: { ended_links: [] } } as const

test("a merged-away record is trimmed by its own id; one in the Lookup, or not there, is left alone", async () => {
  seed({ gone: person({ merged_into: "kept" }), kept: person({ address_book: KEPT, google: google(KEPT), notes: undefined }), away: person({ archived: mark as unknown as Person["archived"] }) })
  const away = JSON.stringify(doc("away"))
  const r = await post({ people: [{ id: "gone" }, { id: "away" }, { id: "nobody" }, { id: "kept" }] })
  assert.deepEqual(r.body.data.results.map((x) => [x.id, x.status]), [["gone", "trimmed"], ["away", "in_lookup"], ["nobody", "not_found"], ["kept", "unchanged"]])
  noSecrets(JSON.stringify(doc("gone")), "the merged-away record")
  assert.equal(doc("gone").merged_into, "kept")
  assert.equal(JSON.stringify(doc("away")), away)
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
  assert.deepEqual(added(Object.keys(HISTORY)).map(([, a]) => String(a.summary).split(":")[0]).sort(), ["Personal details from the phone removed", "Restored from the Lookup"])
})

// ── 5. Together or not at all ────────────────────────────────────────────────────────────────────────────────────

test("a failure leaves that person as they were, names no value, and the rest go on", async () => {
  seed({ nia: person(), omar: person({ name: "Omar Placeholder" }) }, HISTORY)
  db.failAt = db.writes + 2 // The lock is the first write.
  const r = await post({ people: [{ id: "nia" }, { id: "omar" }] })
  assert.deepEqual(r.body.data.results.map((x) => x.status).sort(), ["failed", "trimmed"])
  noSecrets(logged.join("\n"), "the log")
  const failed = r.body.data.results.find((x) => x.status === "failed")!.id as string
  assert.equal(doc(failed).notes, SECRET.note, "nothing half-done")
  assert.equal((await post({ people: [{ id: failed }] })).body.data.results[0].status, "trimmed")
  noSecrets(everything(), "the database")
})

test("an edit's own trim refuses a Lookup record unless it is a restore", async () => {
  seed({ nia: person({ archived: mark as unknown as Person["archived"] }) })
  await assert.rejects(trimContact(store, { id: "nia", actor: FOUNDER, at: AT }), /in the Lookup/)
})

// ── 6. The route ─────────────────────────────────────────────────────────────────────────────────────────────────

test("route: the founder alone; anyone else is refused, and nothing is read out or written", async () => {
  seed({ nia: person() }, HISTORY)
  const before = everything()
  for (const [someone, status] of [
    [null, 401],
    [who("staff@example.test", "crm_only"), 403],
    [who("admin@example.test"), 403],
    [who("super@example.test", "crm_super_admin"), 403],
    [who(FOUNDER, "full_admin", false), 403],
  ] as [User | null, number][]) {
    session = someone
    const get = await GET()
    assert.equal(get.status, status, `GET ${someone?.email ?? "signed out"}`)
    assert.deepEqual(Object.keys(await get.json()), ["error"])
    assert.equal((await post({ people: [{ id: "nia" }] })).status, status, `POST ${someone?.email ?? "signed out"}`)
  }
  assert.equal(everything(), before)
})

test("route: the dry run counts by field, names the ids, holds no value and writes nothing", async () => {
  seed(
    {
      nia: person(),
      omar: person({ name: "Omar Placeholder", notes: "Signed the June contract.", address_book: normalizeAddressBook({ ...KEPT, birthday: { month: 1, day: 5 } }), google: google(KEPT) }),
      ona: person({ name: "Ona Placeholder", notes: undefined, address_book: KEPT, google: google(KEPT) }),
      gone: person({ name: "Mia Merged", merged_into: "nia" }),
      away: person({ archived: mark as unknown as Person["archived"] }),
    },
    HISTORY,
  )
  db.docs.set("crm_google_contact_arrivals/a1", { resource_name: "people/c9", book: book(), display_name: "Zed" })
  const before = everything()
  const r = await GET()
  assert.equal(r.status, 200)
  const text = await r.text()
  assert.equal(everything(), before, "a dry run writes nothing")
  noSecrets(text, "the dry run")
  for (const name of ["Nia", "Omar", "Mia", "studio-example", "210-555", "June"]) assert.ok(!text.includes(name), name)
  const { data } = JSON.parse(text) as { data: import("../core-model/contact-trim-server").TrimPreview }
  assert.equal(data.people.to_trim, 2)
  assert.deepEqual(data.people.ids.sort(), ["nia", "omar"])
  assert.equal(data.people.by_field.birthday, 2)
  assert.equal(data.people.by_field.relations, 1)
  assert.deepEqual([data.people.phone_notes, data.people.phone_note_ids, data.people.crm_notes], [1, ["nia"], 1])
  assert.deepEqual([data.people.history_entries, data.people.company_notes], [3, 1])
  assert.deepEqual([data.absorbed.to_trim, data.absorbed.ids], [1, ["gone"]])
  assert.deepEqual([data.in_lookup, data.arrivals], [1, 1])

  // The trim it describes, then a dry run with nothing left.
  const done = await post({ people: [{ id: "nia" }, { id: "omar" }, { id: "gone" }] })
  assert.equal(done.body.data.arrivals_trimmed, 1)
  noSecrets(JSON.stringify([...db.all("crm_google_contact_arrivals")]), "the waiting arrival")
  const after = ((await (await GET()).json()) as { data: import("../core-model/contact-trim-server").TrimPreview }).data
  assert.deepEqual([after.people.to_trim, after.absorbed.to_trim, after.arrivals], [0, 0, 0])
  assert.equal(doc("omar").notes, "Signed the June contract.")
})

test("route: a bad request is refused whole, and the refusal repeats none of it", async () => {
  seed({ nia: person() })
  const before = everything()
  for (const body of [
    [],
    {},
    { people: [] },
    { people: "nia" },
    { people: [{ id: "nia" }], all: true },
    { people: [{ id: "" }] },
    { people: [{ id: "a/b" }] },
    { people: [{ notes: "Secret-Typo" }] },
    { people: [{ id: "nia", note: "Secret-Typo" }] },
    { people: [{ id: "nia", notes: "" }] },
    { people: [{ id: "nia", notes: null }] },
    { people: [{ id: "nia", title: 7 }] },
    { people: [{ id: "nia" }, { id: "nia" }] },
    { people: Array.from({ length: 101 }, (_, i) => ({ id: `p${i}` })) },
  ]) {
    const r = await post(body)
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80))
    noSecrets(JSON.stringify(r.body), "the refusal")
  }
  assert.equal(everything(), before)
})

test("route: refused while a phone sync runs, and the lock is given back after", async () => {
  seed({ nia: person() })
  const { withContactsLock } = load("../google-contacts/server") as typeof import("../google-contacts/server")
  await withContactsLock(async () => {
    const r = await post({ people: [{ id: "nia" }] })
    assert.deepEqual([r.status, r.body.code], [409, "busy"])
    assert.equal(doc("nia").notes, SECRET.note)
  })
  assert.equal((await post({ people: [{ id: "nia" }] })).body.data.results[0].status, "trimmed")
  assert.notEqual(await withContactsLock(async () => "free"), "busy")
})

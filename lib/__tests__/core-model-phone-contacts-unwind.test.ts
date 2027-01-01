/**
 * Offline. Taking the phone's contacts back out of the CRM (TSK-217; lib/core-model/phone-contacts-unwind.ts and its
 * server half and route), on invented people. The real Firestore code runs against an in-memory database.
 *   1. the dry run: each rule, counts only (no name, address, phone or id), and nothing written;
 *   2. the holds: an old list's record, each kind of reference, and a merge group with either in it;
 *   3. the run: what goes, what is trimmed, and what is left exactly as it was; claims go with their record;
 *   4. nothing without the founder, Touch ID and the approved fingerprint; a changed CRM is refused;
 *   5. batches: a run stopped at any write and sent again ends the same; a later batch does nothing that was not approved;
 *   6. a record left in the Lookup still restores when the other end of a link it lists is gone.
 *
 * Run: tsx --test lib/__tests__/core-model-phone-contacts-unwind.test.ts
 */
import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import type { Activity, Organization, Person } from "../../types/core-model"
import type { User } from "../session-cookie"
import { normalizeAddressBook } from "../core-model/address-book"
import { emailClaimId } from "../core-model/firestore-util"
import { STEP_UP_COOKIE, sessionKey, stepUpRecordId } from "../founder-step-up"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"
import { stubModule } from "./helpers/stub-module"

const load = createRequire(__filename)
const memory = installMemoryFirestore(load)
const FOUNDER = "founder@example.test"
process.env.ADMIN_FOUNDER_EMAIL = FOUNDER

let session: User | null = null
const who = (email: string) => ({ email, name: "Someone", role: "full_admin", emailVerified: true }) as unknown as User
const EXPIRES = new Date(Date.now() + 3_600_000)
stubModule(load.resolve("../auth"), {
  __esModule: true,
  getSession: async () => session,
  getSessionWithExpiry: async () => (session ? { user: session, expiresAt: EXPIRES } : null),
  isCrmSuperAdmin: async () => true,
  requireAdmin: async () => (session ? { session } : { error: "Unauthorized", status: 401 }),
})
let cookie: string | undefined
/** The shape a step-up token has. */
const TOKEN = "t".repeat(43)
stubModule(load.resolve("next/headers"), { cookies: async () => ({ get: (name: string) => (name === STEP_UP_COOKIE && cookie ? { name, value: cookie } : undefined) }) })

const logged: string[] = []
console.log = () => {}
console.warn = () => {}
console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "))

type Preview = import("../core-model/phone-contacts-unwind-server").UnwindPreview
type Progress = import("../core-model/phone-contacts-unwind-server").UnwindProgress
const { GET, POST } = load("../../app/api/admin/core/phone-contacts-unwind/route") as { GET: () => Promise<Response>; POST: (r: Request) => Promise<Response> }
const { runUnwindBatch } = load("../core-model/phone-contacts-unwind-server") as typeof import("../core-model/phone-contacts-unwind-server")
const { restoreFromLookup } = load("../core-model/lookup-move") as typeof import("../core-model/lookup-move")
const { firestoreCoreStore: store } = load("../core-model/firestore-store") as typeof import("../core-model/firestore-store")
const { getCoreView, invalidateCoreView } = load("../core-model/read") as typeof import("../core-model/read")
const { withContactsLock } = load("../core-model/phone-contacts-lock") as typeof import("../core-model/phone-contacts-lock")

const AT = "2026-01-10T15:00:00.000Z"
const SECRET = "Secret-Detail"
type Doc = Record<string, unknown>

const book = (email?: string) =>
  normalizeAddressBook({
    name: { given: "Given", family: "Family" },
    emails: email ? [{ value: email }] : [],
    phones: [{ value: "210-555-0100" }],
    birthday: { month: 4, day: 2, text: SECRET },
    notes: `${SECRET} note`,
    organizations: [{ name: `${SECRET} company`, title: "Producer" }],
  })
const noConsent = { email: { status: "none", basis: "none", source: "google_contacts", at: "" } }
/** A phone person, business and in the CRM unless told otherwise. */
const phone = (id: string, over: Partial<Person> = {}): Doc => {
  const email = `${id}@contact-${id}.test`
  return {
    name: `Name-${id}`,
    emails: [email],
    phones: ["210-555-0100"],
    title: "Producer",
    lifecycle_stage: "contact",
    roles: [],
    consent: noConsent,
    source: "google_contacts",
    relationship: "business",
    visibility: "business",
    address_book: book(email),
    google: { resource_name: `people/${id}`, etag: "e", snapshot: book(email), synced_at: AT },
    legacy_refs: [],
    created_at: AT,
    updated_at: AT,
    ...over,
  }
}
const typed = (id: string, over: Partial<Person> = {}): Doc => phone(id, { source: "manual", address_book: undefined, google: undefined, ...over })
const mark = (reason: string, ended: { id: string; person_id: string; organization_id: string }[] = []) =>
  ({ at: AT, by: FOUNDER, reason, via: "cleanup", before: { ended_links: ended.map((l) => ({ ...l, role: "works_at" })) } }) as unknown as Person["archived"]
const personal = { relationship: "personal", visibility: "private" } as const
const company = (id: string, over: Partial<Organization> = {}): Doc => ({ name: `Company-${id}`, roles: [], visibility: "business", legacy_refs: [], created_at: AT, updated_at: AT, ...over })
const link = (person_id: string, organization_id: string, active = true): Doc => ({ person_id, organization_id, role: "works_at", active, created_at: AT, updated_at: AT })
const entry = (over: Partial<Activity>): Doc => ({ type: "record_edit", source: "manual", occurred_at: AT, contact: {}, summary: "Edited", visibility: "business", created_at: AT, ...over })

let db: MemoryFirestore
const clean = (d: Doc): Doc => JSON.parse(JSON.stringify(d)) as Doc
const put = (path: string, d: Doc) => void db.docs.set(path, clean(d))
function person(id: string, d: Doc) {
  put(`crm_people/${id}`, d)
  for (const e of d.emails as string[]) put(`crm_person_emails/${emailClaimId(e)}`, { email: e, person_id: id, at: AT })
}
function history(id: string, over: Partial<Activity>) {
  put(`crm_activities/${id}`, entry(over))
  put(`crm_activity_triage/${id}`, { activity_id: id, decision: "save", by: FOUNDER, at: AT, ...(over.person_id ? { person_id: over.person_id } : {}) })
}
const has = (path: string) => db.docs.has(path)
const ids = (collection: string) => [...db.all(collection).keys()].sort()
const snapshot = () => JSON.stringify([...db.docs].filter(([p]) => !p.startsWith("founder_step_ups/")).sort(([a], [b]) => a.localeCompare(b)))

function signIn(email: string | null, touchId = true) {
  session = email ? who(email) : null
  cookie = touchId ? TOKEN : undefined
  if (touchId)
    db.docs.set(`founder_step_ups/${stepUpRecordId(TOKEN)}`, {
      email: FOUNDER,
      session_key: sessionKey(FOUNDER, EXPIRES),
      credential_id: "c",
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    })
}
const preview = async (): Promise<Preview> => {
  const r = await GET()
  const body = (await r.json()) as { data: Preview; error?: string }
  assert.equal(r.status, 200, body.error)
  return body.data
}
const post = async (body: unknown) => {
  const r = await POST(new Request("https://example.test/api", { method: "POST", body: JSON.stringify(body) }))
  return { status: r.status, body: (await r.json()) as { error?: string; code?: string; stepUp?: string; data: Progress } }
}

/** One of everything the rules name. */
function seedAll() {
  // In the CRM and business: trimmed, with their company.
  person("keep1", phone("keep1", { notes: `${SECRET} note` }))
  put("crm_organizations/orgcrm", company("orgcrm", { domain: "orgcrm.test" }))
  put("crm_affiliations/l-keep1", link("keep1", "orgcrm"))
  history("h-keep1", { type: "google_contact", person_id: "keep1", organization_id: "orgnote", contact: { name: "Name-keep1", company: `${SECRET} company` }, body: `${SECRET} note` })
  // Personal: deleted.
  person("pers1", phone("pers1", personal))
  put("crm_affiliations/l-pers1", link("pers1", "orgcrm"))
  history("h-pers1", { type: "google_contact", person_id: "pers1", visibility: "private" })
  // In the Lookup: phone people go, others stay untouched.
  person("look1", phone("look1", { archived: mark("not-tied", [{ id: "l-look1", person_id: "look1", organization_id: "orgonly" }]) }))
  put("crm_affiliations/l-look1", link("look1", "orgonly", false))
  person("look2", phone("look2", { ...personal, archived: mark("personal") }))
  person("stay1", typed("stay1", { archived: mark("removed", [{ id: "l-stay1", person_id: "stay1", organization_id: "orgnote" }]) }))
  put("crm_affiliations/l-stay1", link("stay1", "orgnote", false))
  person("typed1", typed("typed1"))
  // Companies in the Lookup.
  put("crm_organizations/orgnote", company("orgnote", { archived: mark("phone-note") as Organization["archived"] }))
  put("crm_organizations/orgonly", company("orgonly", { domain: "orgonly.test", archived: mark("not-tied") as Organization["archived"] }))
  put("crm_org_domains/orgonly.test", { domain: "orgonly.test", organization_id: "orgonly", at: AT })
  put("crm_organizations/orgshared", company("orgshared", { archived: mark("not-tied") as Organization["archived"] }))
  put("crm_affiliations/l-sh1", link("look2", "orgshared"))
  put("crm_affiliations/l-sh2", link("typed1", "orgshared", false))
  put("crm_organizations/orgempty", company("orgempty", { archived: mark("not-tied") as Organization["archived"] }))
  history("h-orgonly", { organization_id: "orgonly" })
  // Merged away: into someone kept, and into someone deleted.
  person("mergedK", phone("mergedK", { emails: ["old@contact-keep1.test"], merged_into: "keep1" }))
  put(`crm_person_emails/${emailClaimId("old@contact-keep1.test")}`, { email: "old@contact-keep1.test", person_id: "keep1", at: AT })
  put("crm_merges/m-keep", { kind: "person", kept_id: "keep1", absorbed_id: "mergedK", by: FOUNDER, at: AT })
  person("mergedP", phone("mergedP", { ...personal, merged_into: "pers1" }))
  put("crm_merges/m-pers", { kind: "person", kept_id: "pers1", absorbed_id: "mergedP", by: FOUNDER, at: AT })
  // The sync's own records, and a Cleanup run.
  put("crm_google_contact_arrivals/a1", { resource_name: "people/zz", book: book("waiting@contact.test"), relationship: "personal", arrived_at: AT })
  put("crm_google_contact_writes/w1", { at: AT })
  put("crm_meta/google_contacts_connection", { sealed: "sealed", version: 1 })
  put("crm_meta/google_contacts_sync", { phase: "sync", sync_token: "t" })
  put("crm_meta/google_contacts_pending/states/s1", { by: FOUNDER, expiresAtMs: 1 })
  put("crm_meta/task_migration", { completed: true })
  put("crm_cleanup_runs/r1", { status: "done", kind: "move", created_at: AT })
  put("crm_cleanup_runs/r1/items/0000", { items: [{ kind: "organization", id: "orgnote", reason: "phone-note", note: SECRET }, { kind: "person", id: "look1", reason: "not-tied" }] })
  put("crm_cleanup_runs/r1/moves/person_look1", { kind: "person", id: "look1" })
}

beforeEach(() => {
  db = memory.reset()
  logged.length = 0
  signIn(FOUNDER)
})

// ── The dry run ─────────────────────────────────────────────────────────────────────────────────────────────────

test("the dry run counts each rule, writes nothing, and returns no name, address, phone or id", async () => {
  seedAll()
  const before = snapshot()
  const r = await GET()
  const body = await r.text()
  assert.equal(r.status, 200)
  assert.equal(snapshot(), before, "a dry run writes nothing")
  const { data } = JSON.parse(body) as { data: Preview }

  assert.deepEqual(data.people.delete, { total: 3, personal_in_crm: 1, in_lookup: 2, in_lookup_by_reason: { "not-tied": 1, personal: 1 } })
  assert.deepEqual(data.people.trim, { total: 1, typed_notes: 0 })
  assert.equal(data.people.phone_people, 4)
  assert.equal(data.people.held.total, 0)
  assert.deepEqual(data.people.not_from_the_phone, { in_crm: 1, in_lookup: 1, personal_in_crm: 0 })
  assert.deepEqual([data.merged_away.phone_people, data.merged_away.delete, data.merged_away.trim], [2, 1, 1])
  assert.deepEqual(data.organizations.delete, { total: 2, by_rule: { phone_note: 1, only_deleted_phone_people: 1 }, linked_to_someone_kept: 1 })
  assert.deepEqual(data.organizations.kept_in_lookup, { total: 2, by_reason: { linked_to_others: 1, no_links: 1 } })
  assert.equal(data.organizations.in_crm, 1)
  assert.deepEqual(data.with_deleted, {
    email_claims: 4,
    domain_claims: 1,
    affiliations: 4,
    activities: 2,
    activities_by_type: { google_contact: 1, record_edit: 1 },
    activities_unlinked: 1,
    triage: 2,
    merges: 1,
  })
  assert.equal(data.left_behind.lookup_marks_naming_a_deleted_link, 1)
  assert.deepEqual(data.sync_records, { connected: true, arrivals: 1, writes: 1, meta_documents: 2, pending_states: 1 })
  assert.deepEqual(data.cleanup_runs, { runs: 1, by_status: { done: 1 }, item_documents: 1, items: 2, items_with_phone_note_text: 1, items_with_contact_details: 0, moves: 1 })
  assert.match(data.fingerprint, /^[a-f0-9]{64}$/)

  // No string but the fingerprint, and no key that is a record's.
  const words: string[] = []
  const walk = (v: unknown, key: string) => {
    if (typeof v === "string") words.push(key)
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k)
  }
  walk(data, "")
  assert.deepEqual(words, ["fingerprint"])
  for (const stored of ["Name-", "Company-", "contact-", ".test", "210-555", SECRET, ...ids("crm_people"), ...ids("crm_organizations"), ...ids("crm_affiliations"), ...ids("crm_activities")])
    assert.ok(!body.includes(stored), `the dry run says ${stored}`)
})

test("the same CRM gives the same fingerprint, and any change to a planned record or what goes with it gives another", async () => {
  seedAll()
  const first = (await preview()).fingerprint
  assert.equal((await preview()).fingerprint, first)
  // The sync writes its own state every run: that is not a change to what was approved.
  put("crm_meta/google_contacts_sync", { phase: "sync", sync_token: "t2" })
  assert.equal((await preview()).fingerprint, first)
  const seen = new Set([first])
  for (const change of [
    () => put("crm_people/pers1", { ...phone("pers1", personal), updated_at: "2026-02-01T00:00:00.000Z" }),
    () => history("h-new", { type: "note", person_id: "look1" }),
    () => put("crm_affiliations/l-new", link("look2", "orgcrm")),
    () => put("crm_tasks/t1", { title: "Call", next_owner: { kind: "person", name: "x", person_id: "look2" } }),
    () => put("crm_google_contact_arrivals/a2", { resource_name: "people/yy", book: book(), arrived_at: AT }),
  ]) {
    change()
    const next = (await preview()).fingerprint
    assert.ok(!seen.has(next))
    seen.add(next)
  }
})

// ── The holds ───────────────────────────────────────────────────────────────────────────────────────────────────

test("a record that stands in for an old list's is held, whichever way it does, and the old one stays hidden", async () => {
  person("sup", phone("sup", { archived: mark("not-tied"), supersedes: ["lead:gone"] }))
  person("refd", phone("refd", { ...personal, legacy_refs: [{ collection: "crm_clients", id: "c1" }] }))
  // Nothing on this record says so: the lead is folded into it by its address when the CRM is read.
  person("fold", phone("fold", { archived: mark("personal"), ...personal }))
  put("leads/l1", { name: "Lead", email: "fold@contact-fold.test", company: "", status: "new", source: "web", created_at: AT })
  person("free", phone("free", personal))
  put("crm_organizations/orgsup", company("orgsup", { archived: mark("phone-note") as Organization["archived"], supersedes: ["client:c9"] }))
  const data = await preview()
  assert.equal(data.people.delete.total, 1)
  assert.equal(data.people.held.total, 3)
  assert.equal(data.people.held.by_reason.old_list_record, 3)
  assert.deepEqual([data.organizations.delete.total, data.organizations.held.by_reason], [0, { old_list_record: 1 }])
  const { body } = await post({ fingerprint: data.fingerprint })
  assert.equal(body.data.finished, true)
  assert.deepEqual(ids("crm_people"), ["fold", "refd", "sup"])
  assert.deepEqual(ids("crm_organizations"), ["orgsup"])
  invalidateCoreView()
  assert.ok(!(await getCoreView()).people.some((p) => p.read_only), "no old record is back in the CRM")
})

test("each kind of reference holds the person it names, and is counted under its kind", async () => {
  const address = (id: string) => `${id}@contact-${id}.test`
  const cases: [string, string, (id: string) => void][] = [
    ["task", "tasks", (id) => put("crm_tasks/t1", { title: "Call", next_owner: { kind: "person", name: "x", person_id: id } })],
    ["oldtask", "tasks", (id) => put("crm_tasks_completed/t2", { title: "Done", next_owner: { kind: "person", name: "x", person_id: id } })],
    ["deal", "deals", (id) => put("crm_opportunities/o1", { contact: { email: address(id).toUpperCase() } })],
    ["triagedlead", "deals", (id) => put("crm_activity_triage/gc:x", { activity_id: "gc:x", decision: "promote", person_id: id, lead_id: "l9" })],
    ["project", "projects", (id) => put("pm_vendors/v1", { name: "Vendor", email: address(id) })],
    ["decided", "decisions", (id) => put("crm_decisions/d1", { subject: { kind: "person", id }, subject_key: `person:${id}` })],
    ["decidedhash", "decisions", (id) => put("crm_decisions/d2", { subject_key: `contact:${emailClaimId(address(id))}` })],
    ["approval", "send_approvals", (id) => put("crm_send_approvals/s1", { payload: { to: [address(id)] } })],
    ["recipient", "messages", (id) => put("crm_message_recipients/p1", { emails: [address(id)] })],
    ["mailed", "messages", (id) => history("h-mail", { type: "email", email: { direction: "sent", from: "434@example.test", to: [address(id)], cc: [], subject: "x" } })],
    ["asked", "inquiries", (id) => history("h-form", { type: "form_submission", contact: { email: address(id) } })],
    ["oldform", "inquiries", (id) => put("crm_activity_triage/contact-form:f1", { activity_id: "contact-form:f1", decision: "save", person_id: id })],
  ]
  for (const [id, , refer] of cases) {
    person(id, phone(id, { archived: mark("not-tied") }))
    refer(id)
  }
  person("granted", phone("granted", { ...personal, consent: { email: { status: "granted", basis: "subscribed", source: "newsletter", at: AT } } }))
  person("free", phone("free", personal))
  const data = await preview()
  const expected: Record<string, number> = { consent: 1 }
  for (const [, kind] of cases) expected[kind] = (expected[kind] ?? 0) + 1
  assert.deepEqual(data.people.held.by_reference, expected)
  assert.deepEqual(data.people.held.by_reason, { referenced: cases.length + 1 })
  assert.equal(data.people.delete.total, 1)
  await post({ fingerprint: data.fingerprint })
  assert.deepEqual(ids("crm_people"), [...cases.map(([id]) => id), "granted"].sort())
})

test("a company something refers to is held; one in use in the CRM, or made by an add run, never goes", async () => {
  person("p", phone("p", personal))
  const lookup = mark("not-tied") as Organization["archived"]
  put("crm_organizations/decided", company("decided", { archived: mark("phone-note") as Organization["archived"] }))
  put("crm_decisions/d1", { subject_key: "organization:decided" })
  put("crm_organizations/mailed", company("mailed", { archived: lookup }))
  put("crm_affiliations/l1", link("p", "mailed"))
  history("h1", { type: "email", organization_id: "mailed", email: { direction: "received", from: "a@b.test", to: [], cc: [], subject: "x" } })
  put("crm_organizations/added", company("added", { archived: lookup, saved_by_run: "r1" }))
  put("crm_affiliations/l2", link("p", "added"))
  put("crm_organizations/crm", company("crm", { visibility: "private" }))
  put("crm_affiliations/l3", link("p", "crm"))
  const data = await preview()
  assert.equal(data.organizations.delete.total, 0)
  assert.deepEqual(data.organizations.held, { total: 3, by_reason: { referenced: 2, private_in_use: 1 }, by_reference: { decisions: 1, messages: 1 } })
  assert.deepEqual(data.organizations.kept_in_lookup.by_reason, { other_origin: 1 })
  assert.equal(data.left_behind.private_organizations_in_crm, 1)
  await post({ fingerprint: data.fingerprint })
  assert.equal(ids("crm_organizations").length, 4)
  assert.deepEqual(ids("crm_people"), [])
})

test("a company only the founder sees goes when it is empty, is held when it is not, and is opened when the CRM already shows it", async () => {
  const hidden = (id: string, over: Partial<Organization> = {}) => put(`crm_organizations/${id}`, company(id, { visibility: "private", ...over }))
  hidden("empty")
  history("h-empty", { organization_id: "empty" })
  person("kept", typed("kept"))
  put("crm_affiliations/l-ended", link("kept", "empty", false))
  history("h-kept", { type: "note", person_id: "kept", organization_id: "empty" })
  hidden("site", { domain: "site.test" })
  hidden("role", { roles: ["vendor"] as Organization["roles"] })
  hidden("staffed")
  put("crm_affiliations/l-staffed", link("kept", "staffed"))
  hidden("decided")
  put("crm_decisions/d1", { subject_key: "organization:decided" })
  // A client by the same name: the CRM shows the two as one business company.
  hidden("client", { name: "Sample Client" })
  put("crm_clients/c1", { name: "Sample Client", company_name: "Sample Client", status: "active", created_at: AT, updated_at: AT })
  put("crm_organizations/open", company("open"))
  put("crm_organizations/locked", company("locked", { visibility: "restricted" }))
  const data = await preview()
  assert.deepEqual(data.organizations.delete.by_rule, { empty_private: 1 })
  assert.deepEqual(data.organizations.held, { total: 4, by_reason: { private_in_use: 3, referenced: 1 }, by_reference: { decisions: 1 } })
  assert.equal(data.organizations.open, 1)
  assert.equal(data.left_behind.private_organizations_in_crm, 4)

  const { body } = await post({ fingerprint: data.fingerprint })
  assert.deepEqual(body.data.totals, { done: 2, changed: 0, no_longer_planned: 0, failed: 0 })
  assert.deepEqual(ids("crm_organizations"), ["client", "decided", "locked", "open", "role", "site", "staffed"])
  const seen = (id: string) => (db.all("crm_organizations").get(id) as unknown as Organization).visibility
  assert.deepEqual(["client", "decided", "site", "locked"].map(seen), ["business", "private", "private", "restricted"])
  assert.equal(has("crm_activities/h-empty"), false)
  // Someone else's own history stays, without the company.
  assert.equal(db.docs.get("crm_activities/h-kept")?.organization_id, null)
  assert.equal(has("crm_people/kept"), true)
})

test("an empty private company that gains a person, a task or an edit after the run began is left whole", async () => {
  for (const [change, left] of [
    [() => put("crm_affiliations/l-new", link("kept", "second")), "no_longer_planned"],
    [() => put("crm_tasks/t1", { title: "x", organization_id: "second" }), "no_longer_planned"],
    [() => put("crm_organizations/second", company("second", { visibility: "private", updated_at: "2026-02-01T00:00:00.000Z" })), "changed"],
  ] as const) {
    db = memory.reset()
    signIn(FOUNDER)
    person("kept", typed("kept"))
    put("crm_organizations/first", company("first", { visibility: "private" }))
    put("crm_organizations/second", company("second", { visibility: "private" }))
    const { fingerprint } = await preview()
    assert.equal((await runUnwindBatch(fingerprint, FOUNDER, { size: 1 })).batch.done, 1)
    change()
    const end = await runUnwindBatch(fingerprint, FOUNDER, { size: 1 })
    assert.deepEqual([end.finished, end.batch[left]], [true, 1])
    assert.deepEqual(ids("crm_organizations"), ["second"])
  }
})

test("the Cleanup's plans lose their names, addresses and notes, keep the rest, and are closed", async () => {
  const items = [
    { kind: "organization", id: "o1", reason: "phone-note", note: SECRET, note_people: ["p1"] },
    { kind: "person", id: "p1", reason: "not-tied" },
  ]
  put("crm_cleanup_runs/moved", { status: "done", kind: "move", moved: 2, created_at: AT })
  put("crm_cleanup_runs/moved/items/0000", { items })
  put("crm_cleanup_runs/added", { status: "done", kind: "add", moved: 1, created_at: AT })
  put("crm_cleanup_runs/added/items/0000", { items: [{ action: "add", name: `${SECRET} name`, email: `${SECRET}@home.test`, sources: ["inbox"], company: "made-up.test" }] })
  put("crm_cleanup_runs/plain", { status: "done", kind: "move", created_at: AT })
  put("crm_cleanup_runs/plain/items/0000", { items: [items[1]] })
  put("crm_cleanup_runs/busy", { status: "running", kind: "move", created_at: AT, lease_until: new Date(Date.now() + 60_000).toISOString() })
  put("crm_cleanup_runs/busy/items/0000", { items })
  const data = await preview()
  assert.equal(data.steps, 3)
  const { body } = await post({ fingerprint: data.fingerprint })
  assert.deepEqual(body.data.totals, { done: 2, changed: 1, no_longer_planned: 0, failed: 0 })
  assert.deepEqual(db.docs.get("crm_cleanup_runs/moved/items/0000"), { items: [{ kind: "organization", id: "o1", reason: "phone-note", note_people: ["p1"] }, items[1]] })
  assert.deepEqual(db.docs.get("crm_cleanup_runs/added/items/0000"), { items: [{ action: "add", sources: ["inbox"], company: "made-up.test" }] })
  // A run at work is left whole, and one that held no text keeps its Undo.
  assert.deepEqual(db.docs.get("crm_cleanup_runs/busy/items/0000"), { items })
  assert.deepEqual(["moved", "added", "plain", "busy"].map((r) => Boolean(db.docs.get(`crm_cleanup_runs/${r}`)?.closed_at)), [true, true, false, false])

  const { undoCleanupBatch } = load("../core-model/cleanup-server") as typeof import("../core-model/cleanup-server")
  const end = snapshot()
  await assert.rejects(undoCleanupBatch("moved", FOUNDER, { founder: true }), (e: { code?: string }) => e.code === "closed")
  assert.equal(snapshot(), end)
  put("crm_cleanup_runs/busy", { ...db.docs.get("crm_cleanup_runs/busy"), lease_until: "" })
  const next = await preview()
  assert.equal(next.steps, 1)
  await post({ fingerprint: next.fingerprint })
  assert.ok(!JSON.stringify([...db.docs].filter(([p]) => p.startsWith("crm_cleanup_runs/"))).includes(SECRET))
  assert.equal((await preview()).steps, 0)
})

test("no route makes a personal contact any more, and the founder's own add is business", async () => {
  const people = load("../../app/api/admin/core/people/route") as { POST: (r: Request) => Promise<Response> }
  const one = load("../../app/api/admin/core/people/[id]/route") as { PATCH: (r: Request, c: unknown) => Promise<Response> }
  const triage = load("../../app/api/admin/core/inbox/[activityId]/triage/route") as { POST: (r: Request, c: unknown) => Promise<Response> }
  const send = (method: string, body: unknown) => new Request("https://example.test/api", { method, body: JSON.stringify(body) })
  person("typed1", typed("typed1"))
  const before = snapshot()
  for (const r of [
    await people.POST(send("POST", { name: "New Person", relationship: "personal" })),
    await one.PATCH(send("PATCH", { relationship: "personal" }), { params: Promise.resolve({ id: "typed1" }) }),
    await triage.POST(send("POST", { decision: "save", relationship: "personal" }), { params: Promise.resolve({ activityId: "a" }) }),
  ])
    assert.equal(r.status, 400)
  assert.equal(snapshot(), before)
  const r = await people.POST(send("POST", { name: "New Person", email: "new@made-up.test" }))
  const { data } = (await r.json()) as { data: Person }
  assert.deepEqual([r.status, data.relationship, data.visibility], [201, "business", "business"])
})

test("a merge group is deleted whole or not at all, and a kept person's copy still resolves to them", async () => {
  // A held copy, and a copy that never came from the phone, each hold everyone in their group.
  person("rootA", phone("rootA", personal))
  person("copyA", phone("copyA", { ...personal, merged_into: "rootA" }))
  put("crm_tasks/t1", { next_owner: { person_id: "copyA" } })
  person("rootB", phone("rootB", { archived: mark("not-tied") }))
  person("copyB", typed("copyB", { merged_into: "rootB" }))
  // A personal copy of someone kept, one whose target is missing, and a trimmed copy.
  person("rootC", phone("rootC"))
  person("copyC", phone("copyC", { ...personal, merged_into: "rootC" }))
  person("copyD", phone("copyD", { merged_into: "rootC" }))
  history("h-copyD", { type: "note", person_id: "copyD", contact: {}, summary: "Called" })
  person("lost", phone("lost", { ...personal, merged_into: "nobody" }))
  const data = await preview()
  assert.equal(data.people.delete.total, 0)
  assert.equal(data.merged_away.delete, 0)
  assert.deepEqual(data.people.held.by_reason, { merged_with_a_kept_record: 2 })
  assert.deepEqual(data.merged_away.held.by_reason, { referenced: 1, personal_copy_of_a_kept_person: 1, merge_target_missing: 1 })
  assert.equal(data.merged_away.trim, 1)
  await post({ fingerprint: data.fingerprint })
  assert.equal(ids("crm_people").length, 8)
  const copy = db.all("crm_people").get("copyD") as unknown as Person
  assert.deepEqual([copy.merged_into, copy.google, copy.address_book], ["rootC", null, null])
  invalidateCoreView()
  assert.equal((await getCoreView()).activities.find((a) => a.id === "h-copyD")?.person_id, "rootC")
})

// ── The run ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("the run does what was counted: claims go with their record, and everything else stays as it was", async () => {
  seedAll()
  const untouched = ["crm_people/stay1", "crm_people/typed1", "crm_organizations/orgcrm", "crm_organizations/orgshared", "crm_organizations/orgempty", "crm_affiliations/l-keep1", "crm_affiliations/l-sh2", "crm_merges/m-keep", "crm_meta/task_migration", "crm_cleanup_runs/r1/moves/person_look1"]
  const before = new Map(untouched.map((p) => [p, JSON.stringify(db.docs.get(p))]))
  const { fingerprint, steps } = await preview()
  const { status, body } = await post({ fingerprint })
  assert.equal(status, 200)
  assert.equal(body.data.finished, true)
  assert.deepEqual(body.data.totals, { done: steps, changed: 0, no_longer_planned: 0, failed: 0 })
  assert.equal(body.data.sync_records_deleted, 5)

  assert.deepEqual(ids("crm_people"), ["keep1", "mergedK", "stay1", "typed1"])
  assert.deepEqual(ids("crm_organizations"), ["orgcrm", "orgempty", "orgshared"])
  assert.deepEqual(ids("crm_affiliations"), ["l-keep1", "l-sh2"])
  assert.deepEqual(ids("crm_merges"), ["m-keep"])
  const holders = [...db.all("crm_person_emails").values()].map((c) => c.person_id).sort()
  assert.deepEqual(holders, ["keep1", "keep1", "stay1", "typed1"])
  assert.deepEqual(ids("crm_org_domains"), [])
  for (const [p, was] of before) assert.equal(JSON.stringify(db.docs.get(p)), was, p)

  const kept = db.all("crm_people").get("keep1") as unknown as Person
  assert.deepEqual([kept.name, kept.emails, kept.phones, kept.title], ["Name-keep1", ["keep1@contact-keep1.test"], ["210-555-0100"], "Producer"])
  assert.deepEqual([kept.google, kept.address_book, kept.notes], [null, null, null])
  const arrival = db.all("crm_activities").get("h-keep1") as unknown as Activity
  assert.deepEqual([arrival.contact.company, arrival.body, arrival.organization_id, arrival.person_id], [undefined, null, null, "keep1"])
  for (const c of ["crm_people", "crm_activities"]) assert.ok(!JSON.stringify([...db.all(c)]).includes(SECRET), c)
  // Every entry left has its decision, so nothing lands in the inbox.
  assert.deepEqual(ids("crm_activities").filter((id) => !has(`crm_activity_triage/${id}`)), [])

  assert.deepEqual([ids("crm_google_contact_arrivals"), ids("crm_google_contact_writes"), ids("crm_meta/google_contacts_pending/states")], [[], [], []])
  assert.deepEqual(ids("crm_meta").filter((id) => id.startsWith("google_contacts_")), [])
  assert.deepEqual(ids(`crm_meta/phone_contacts_unwind/runs/${fingerprint}/steps`), [], "no id is kept")

  const after = await preview()
  assert.deepEqual([after.steps, after.people.already_trimmed, after.merged_away.already_trimmed], [0, 1, 1])
  // The same approval again does nothing.
  const end = snapshot()
  assert.equal((await post({ fingerprint })).body.data.finished, true)
  assert.equal(snapshot(), end)
})

test("a history too long for one transaction goes in parts, and the record last", async () => {
  person("long", phone("long", personal))
  for (let i = 0; i < 500; i++) history(`h${i}`, { type: "note", person_id: "long" })
  const { fingerprint } = await preview()
  const { body } = await post({ fingerprint })
  assert.deepEqual(body.data.totals, { done: 1, changed: 0, no_longer_planned: 0, failed: 0 })
  for (const c of ["crm_people", "crm_activities", "crm_activity_triage", "crm_person_emails"]) assert.deepEqual(ids(c), [], c)
})

// ── Who, and under what approval ────────────────────────────────────────────────────────────────────────────────

test("only the founder, and a POST only with Touch ID; a refusal changes nothing", async () => {
  seedAll()
  const { fingerprint } = await preview()
  const before = snapshot()
  for (const [email, status] of [[null, 401], ["staffer@example.test", 403]] as const) {
    signIn(email)
    assert.equal((await GET()).status, status)
    assert.equal((await post({ fingerprint })).status, status)
  }
  signIn(FOUNDER, false)
  const r = await post({ fingerprint })
  assert.deepEqual([r.status, r.body.stepUp], [403, "required"])
  assert.equal(snapshot(), before)
})

test("refused without the approved fingerprint, or once anything in it has changed", async () => {
  seedAll()
  const { fingerprint } = await preview()
  const before = snapshot()
  for (const body of [{}, { fingerprint: "" }, { fingerprint: "x" }, { fingerprint, force: true }, { fingerprint: [fingerprint] }]) assert.equal((await post(body)).status, 400)
  const wrong = await post({ fingerprint: "0".repeat(64) })
  assert.deepEqual([wrong.status, wrong.body.code], [409, "fingerprint_mismatch"])
  assert.equal(snapshot(), before)
  put("crm_people/look1", { ...phone("look1", { archived: mark("not-tied") }), updated_at: "2026-03-01T00:00:00.000Z" })
  const changed = snapshot()
  const r = await post({ fingerprint })
  assert.deepEqual([r.status, r.body.code], [409, "fingerprint_mismatch"])
  assert.equal(snapshot(), changed, "the sync's records included")
})

test("refused while another run holds the lock, and when a list could not be read", async () => {
  seedAll()
  const { fingerprint } = await preview()
  await withContactsLock(async () => {
    const r = await post({ fingerprint })
    assert.deepEqual([r.status, r.body.code], [409, "busy"])
  })
  assert.ok(has("crm_people/pers1"))
  const collection = db.collection.bind(db)
  db.collection = (name: string) => {
    if (name === "contact_forms") throw new Error("quota")
    return collection(name)
  }
  assert.notEqual((await GET()).status, 200)
  assert.notEqual((await post({ fingerprint })).status, 200)
  assert.ok(has("crm_people/pers1"))
})

// ── Batches ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** What a run leaves, without what differs from run to run: the trims' own entries, times and the run's record. */
const settled = () =>
  JSON.stringify(
    [...db.docs]
      .filter(([p]) => !p.startsWith("crm_meta/phone_contacts_unwind") && !p.startsWith("founder_step_ups/") && !/^crm_activit(y_triage|ies)\/id\d+$/.test(p))
      .map(([p, d]) => [p, { ...d, updated_at: undefined, ...(d.closed_at ? { closed_at: "set" } : {}) }])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  )

test("a run in small batches, or stopped at any write and sent again, ends the same", async () => {
  seedAll()
  const { fingerprint, steps } = await preview()
  await runUnwindBatch(fingerprint, FOUNDER)
  const end = settled()
  const trims = ids("crm_activities").length

  seedAgain()
  let calls = 0
  for (let p = await runUnwindBatch(fingerprint, FOUNDER, { size: 1 }); !p.finished; p = await runUnwindBatch(fingerprint, FOUNDER, { size: 1 })) {
    calls++
    assert.equal(p.processed, calls)
    assert.ok(!has("crm_meta/google_contacts_connection"), "no sync from an older deployment can run between batches")
  }
  assert.equal(calls + 1, steps)
  assert.equal(settled(), end)

  for (let n = 1; ; n++) {
    assert.ok(n < 200, "the run never finished")
    seedAgain()
    db.deadFrom = n
    let stopped = false
    try {
      const p = await runUnwindBatch(fingerprint, FOUNDER)
      stopped = p.totals.failed > 0
    } catch {
      stopped = true
    }
    if (!stopped) break
    db.deadFrom = 0
    // The stopped batch gave no lock back: its five minutes pass.
    db.docs.delete("crm_meta/google_contacts_lock")
    const p = await runUnwindBatch(fingerprint, FOUNDER)
    assert.equal(p.finished, true, `stopped at write ${n}`)
    assert.equal(p.totals.failed + p.totals.changed + p.totals.no_longer_planned, 0, `stopped at write ${n}`)
    assert.equal(settled(), end, `stopped at write ${n}`)
    assert.equal(ids("crm_activities").length, trims, `stopped at write ${n}: one trim entry each`)
  }
})

/** The seed again, in a database of its own. */
function seedAgain() {
  db = memory.reset()
  seedAll()
}

test("a later batch does only what was approved, and leaves whole anything changed, referred to or added to since", async () => {
  for (const id of ["a1", "a2", "a3", "a4", "a5", "a6"]) person(id, phone(id, personal))
  const { fingerprint } = await preview()
  const first = await runUnwindBatch(fingerprint, FOUNDER, { size: 1 })
  assert.deepEqual([first.finished, first.processed, ids("crm_people")], [false, 1, ["a2", "a3", "a4", "a5", "a6"]])
  assert.equal((await preview()).unfinished_runs[0].fingerprint, fingerprint)

  put("crm_people/a2", { ...phone("a2", { ...personal, name: "Edited" }), updated_at: "2026-03-01T00:00:00.000Z" })
  put("crm_tasks/t1", { next_owner: { person_id: "a3" } })
  history("h-new", { type: "note", person_id: "a4" })
  put("crm_people/a5", { ...phone("a5"), updated_at: "2026-03-01T00:00:00.000Z" })
  person("new", phone("new", personal))

  const { body } = await post({ fingerprint })
  assert.equal(body.data.finished, true)
  assert.deepEqual(body.data.totals, { done: 2, changed: 2, no_longer_planned: 2, failed: 0 })
  assert.deepEqual(ids("crm_people"), ["a2", "a3", "a4", "a5", "new"])
  assert.ok(has("crm_activities/h-new"))
  assert.equal(ids("crm_person_emails").length, 5)
  assert.ok((db.all("crm_people").get("a5") as unknown as Person).google, "not trimmed either: nobody approved it")
})

test("a trim leaves alone someone edited since the approval", async () => {
  for (const id of ["k1", "k2"]) person(id, phone(id))
  const { fingerprint } = await preview()
  await runUnwindBatch(fingerprint, FOUNDER, { size: 1 })
  put("crm_people/k2", { ...phone("k2", { title: "Edited" }), updated_at: "2026-03-01T00:00:00.000Z" })
  const { body } = await post({ fingerprint })
  assert.deepEqual(body.data.totals, { done: 1, changed: 1, no_longer_planned: 0, failed: 0 })
  const [k1, k2] = ["k1", "k2"].map((id) => db.all("crm_people").get(id) as unknown as Person)
  assert.deepEqual([k1.google, !!k2.google, k2.title], [null, true, "Edited"])
})

test("a run over a day old needs a new dry run", async () => {
  for (const id of ["a1", "a2"]) person(id, phone(id, personal))
  const { fingerprint } = await preview()
  await runUnwindBatch(fingerprint, FOUNDER, { size: 1 })
  const path = `crm_meta/phone_contacts_unwind/runs/${fingerprint}`
  db.docs.set(path, { ...db.docs.get(path), started_at: "2026-01-01T00:00:00.000Z" })
  const r = await post({ fingerprint })
  assert.deepEqual([r.status, r.body.code], [409, "fingerprint_mismatch"])
  assert.deepEqual(ids("crm_people"), ["a2"])
  assert.equal((await preview()).unfinished_runs.length, 0)
})

test("one refused write is counted, named nowhere in the log, and left for the next dry run", async () => {
  for (const id of ["a1", "a2"]) person(id, phone(id, personal))
  const { fingerprint } = await preview()
  const run = db.runTransaction.bind(db)
  db.runTransaction = ((fn: (tx: unknown) => Promise<unknown>) =>
    run(async (tx) => {
      const out = await fn(tx)
      if (!has("crm_people/a1") || out !== "done") return out
      throw new Error("refused for a1@contact-a1.test")
    })) as typeof db.runTransaction
  const { body } = await post({ fingerprint })
  db.runTransaction = run
  assert.equal(body.data.totals.failed, 2)
  assert.ok(!/a1|a2|@/.test(logged.join("\n")), logged.join("\n"))
  const again = await preview()
  assert.equal(again.people.delete.total, 2)
})

// ── The Lookup afterwards ───────────────────────────────────────────────────────────────────────────────────────

test("someone left in the Lookup still restores when a company their mark lists is gone", async () => {
  seedAll()
  const { fingerprint } = await preview()
  await post({ fingerprint })
  assert.ok(!has("crm_affiliations/l-stay1"))
  await restoreFromLookup(store, { kind: "person", id: "stay1", actor: FOUNDER, viewer: { founder: true }, via: "admin" })
  assert.equal((db.all("crm_people").get("stay1") as unknown as Person).archived, null)
  assert.ok(!has("crm_affiliations/l-stay1"), "the link is not made again")
})

/**
 * Offline. Editing People and Organizations on /admin/people (V1 item 4; founder, 2026-11-14, "approve the edit
 * build"), against the in-memory store and the real read-time adapters and assembly:
 *   1. permissions by role: staff cannot see or edit a personal (private) contact; only the founder changes
 *      personal/business; only full admins restrict;
 *   2. a record read from an old collection: an edit saves one core record that supersedes it, and the old collection
 *      is never written (the edit service is given no path to it);
 *   3. no duplicate in the list after the edit: the read path shows the saved record only;
 *   4. clients never revert;
 *   5. the cold-gate lock: a cold Person's source, country and location stay locked;
 *   6. personal stays private, and every edit is logged as a triaged Activity carrying the record's visibility;
 *   7. the founder's case: a client contact moved from the client's Organization to a new one on his own domain;
 *   8. a private company opens to staff when the founder links a business contact to it, and its personal contacts stay
 *      hidden (TSK-167); a contact's history that others can read never names one that is still private (TSK-168), nor
 *      does an entry stored before that rule, which is shown without the name and never rewritten (TSK-176).
 *
 * Run: tsx --test lib/__tests__/core-model-edit.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ClientRecord, Lead } from "../../types/crm-types"
import type { Organization, Person } from "../../types/core-model"
import { adaptClient, adaptLead, emptyBundle, type CoreBundle } from "../core-model/adapters"
import { assembleCoreView, type CoreView } from "../core-model/assemble"
import { editOrganizationRecord, editPersonRecord, type EditContext } from "../core-model/edit"
import { filterViewFor, lookupViewFor, type Viewer } from "../core-model/view-filter"
import { CoreRuleError, logEdit, WEBSITE_NOT_USABLE } from "../core-model/service"
import { MemoryStore } from "./helpers/core-memory-store"

const ROOT = join(__dirname, "..", "..")
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8")
const AT = "2026-11-14T15:00:00.000Z"

const FOUNDER: Viewer = { role: "crm_super_admin", superAdmin: true, founder: true }
const FULL_ADMIN: Viewer = { role: "full_admin", superAdmin: false, founder: false }
const STAFF: Viewer = { role: "crm_only", superAdmin: false, founder: false }

const ctx = (viewer: Viewer): EditContext => ({ viewer, actor: "editor@example.test", cohorts: [], now: () => AT })

/** The view a viewer sees: stored records plus the read-time ones, assembled and filtered, as the routes read it. */
function viewOf(store: MemoryStore, adapted: CoreBundle[], viewer: Viewer): CoreView {
  const stored: CoreBundle = {
    people: [...store.people.values()],
    organizations: [...store.orgs.values()],
    affiliations: [...store.affs.values()],
    activities: [...store.activities.values()],
  }
  return filterViewFor(assembleCoreView(stored, adapted, new Set(store.triage.keys())), viewer)
}

/** The founder's case, invented: a client row whose only contact works at another company. */
const CLIENT = {
  id: "c1",
  company_name: "First Foundation (a note)",
  status: "active",
  contacts: [{ id: "k1", name: "Pat Doe", email: "pat@seconddevices.test", role: "Director" }],
} as unknown as ClientRecord

const LEAD = (over: Partial<Lead> = {}) =>
  ({
    id: "L1",
    name: "Ana Reyes",
    company: "Alamo Labs",
    email: "ana@alamolabs.test",
    source: "web",
    status: "new",
    created_at: AT,
    updated_at: AT,
    ...over,
  }) as Lead

async function rejects(p: Promise<unknown>, status: number, code?: string) {
  try {
    await p
  } catch (err) {
    assert.ok(err instanceof CoreRuleError, `expected a rule error, got ${String(err)}`)
    assert.equal(err.status, status)
    if (code) assert.equal(err.code, code)
    return
  }
  assert.fail("expected the edit to be refused")
}

async function storedPersonal(store: MemoryStore): Promise<Person> {
  return store.createPerson({
    name: "Old Friend",
    emails: ["friend@example.test"],
    phones: [],
    lifecycle_stage: "contact",
    roles: [],
    consent: { email: { status: "none", basis: "none", source: "google_contacts", at: "" } },
    source: "google_contacts",
    visibility: "private",
    relationship: "personal",
    legacy_refs: [],
  })
}

// ── 1. Permissions by role ───────────────────────────────────────────────────────────────────────────────────

test("permissions: staff and full admins cannot see or edit a personal contact; the founder can", async () => {
  const store = new MemoryStore()
  const friend = await storedPersonal(store)
  for (const viewer of [STAFF, FULL_ADMIN]) {
    await rejects(editPersonRecord(store, viewOf(store, [], viewer), friend.id, { name: "X" }, ctx(viewer)), 404)
  }
  const edited = await editPersonRecord(store, viewOf(store, [], FOUNDER), friend.id, { name: "Old Friend Jr" }, ctx(FOUNDER))
  assert.equal(edited.name, "Old Friend Jr")
})

test("permissions: only the founder changes personal/business; only a full admin restricts", async () => {
  const store = new MemoryStore()
  const v = () => viewOf(store, [adaptLead(LEAD())], STAFF)
  const id = v().people[0].id
  await rejects(editPersonRecord(store, v(), id, { relationship: "personal" }, ctx(STAFF)), 403)
  await rejects(editPersonRecord(store, v(), id, { visibility: "restricted" }, ctx(STAFF)), 403)
  await rejects(editPersonRecord(store, v(), id, { visibility: "private" }, ctx(FOUNDER)), 400)
  const restricted = await editPersonRecord(store, viewOf(store, [adaptLead(LEAD())], FULL_ADMIN), id, { visibility: "restricted" }, ctx(FULL_ADMIN))
  assert.equal(restricted.visibility, "restricted")
})

test("permissions: staff may edit a business contact", async () => {
  const store = new MemoryStore()
  const view = viewOf(store, [adaptLead(LEAD())], STAFF)
  const p = await editPersonRecord(store, view, view.people[0].id, { title: "COO" }, ctx(STAFF))
  assert.equal(p.title, "COO")
})

// ── 2 and 3. A legacy record: one superseding record, no duplicate, the old collection untouched ───────────────

test("legacy: editing a lead's Person saves one record that supersedes it; the list shows it once", async () => {
  const store = new MemoryStore()
  const lead = LEAD()
  const before = JSON.stringify(lead)
  const adapted = [adaptLead(lead)]
  const view = viewOf(store, adapted, FOUNDER)
  assert.equal(view.people[0].read_only, true)
  const saved = await editPersonRecord(store, view, "lead:L1", { name: "Ana M. Reyes", phones: ["210-555-0101"] }, ctx(FOUNDER))
  assert.equal(store.people.size, 1, "exactly one stored Person")
  assert.deepEqual(saved.supersedes, ["lead:L1"])
  assert.ok(saved.legacy_refs.some((r) => r.collection === "leads" && r.id === "L1"), "linked by legacy_ref")
  assert.equal(JSON.stringify(lead), before, "the old record is not changed")

  const after = viewOf(store, adapted, FOUNDER)
  assert.equal(after.people.length, 1, "no duplicate")
  assert.equal(after.people[0].id, saved.id)
  assert.equal(after.people[0].name, "Ana M. Reyes")
  assert.equal(after.people[0].read_only, undefined)
  assert.ok(after.activities.some((a) => a.id === "leads:L1" && a.person_id === saved.id), "its history follows it")

  // A second edit edits the saved record; nothing new is created.
  await editPersonRecord(store, after, saved.id, { title: "CEO" }, ctx(FOUNDER))
  assert.equal(store.people.size, 1)
})

test("legacy: a contact with no email is superseded by id, so it never shows twice", async () => {
  const store = new MemoryStore()
  const client = { id: "c2", company_name: "Quiet Co", status: "active", contacts: [{ id: "k9", name: "No Email" }] } as unknown as ClientRecord
  const adapted = [adaptClient(client)]
  const view = viewOf(store, adapted, FOUNDER)
  const p = view.people.find((x) => x.name === "No Email") as Person
  await editPersonRecord(store, view, p.id, { name: "Has A Name Now" }, ctx(FOUNDER))
  const names = viewOf(store, adapted, FOUNDER).people.map((x) => x.name)
  assert.deepEqual(names, ["Has A Name Now"])
})

test("legacy: editing a client row's Organization saves one record that supersedes it", async () => {
  const store = new MemoryStore()
  const adapted = [adaptClient({ id: "c3", company_name: "Acme", website: "acme.test", status: "active" } as ClientRecord)]
  const view = viewOf(store, adapted, FOUNDER)
  const saved = await editOrganizationRecord(store, view, "client:c3", { industry: "Manufacturing" }, ctx(FOUNDER))
  assert.deepEqual(saved.supersedes, ["client:c3"])
  const after = viewOf(store, adapted, FOUNDER)
  assert.equal(after.organizations.length, 1)
  assert.equal(after.organizations[0].industry, "Manufacturing")
  assert.equal(after.organizations[0].id, saved.id)
})

test("legacy: the edit service never reaches an old collection", () => {
  const src = read("lib/core-model/edit.ts")
  for (const forbidden of ["firestore-leads", "firestore-crm", "firestore-contact-forms", "getDb", "aimsatx"]) {
    assert.doesNotMatch(src, new RegExp(forbidden), `edit.ts does not touch ${forbidden}`)
  }
  for (const route of ["app/api/admin/core/people/[id]/route.ts", "app/api/admin/core/organizations/[id]/route.ts"]) {
    const r = read(route)
    assert.match(r, /getVisibleCoreView\(viewer\)/, `${route} edits within the viewer's own view`)
    assert.doesNotMatch(r, /updateLead|updateClient|updateContactForm/)
  }
})

test("legacy: saving without a change writes nothing", async () => {
  const store = new MemoryStore()
  const view = viewOf(store, [adaptLead(LEAD())], FOUNDER)
  const p = view.people[0]
  const links = view.affiliations.filter((a) => a.person_id === p.id).map((a) => ({ organization_id: a.organization_id, role: a.role, title: a.title }))
  await editPersonRecord(store, view, p.id, { name: p.name, links }, ctx(FOUNDER))
  assert.equal(store.writes, 0)
})

// ── 4. Clients never revert ──────────────────────────────────────────────────────────────────────────────────

test("clients never revert: a customer cannot be moved back, stored or read-time", async () => {
  const store = new MemoryStore()
  const adapted = [adaptLead(LEAD({ status: "converted" }))]
  const view = viewOf(store, adapted, FOUNDER)
  assert.equal(view.people[0].lifecycle_stage, "customer")
  await rejects(editPersonRecord(store, view, view.people[0].id, { lifecycle_stage: "lead" }, ctx(FOUNDER)), 409, "client_never_reverts")
  assert.equal(store.writes, 0, "refused before anything is saved")
  const saved = await editPersonRecord(store, view, view.people[0].id, { title: "Owner" }, ctx(FOUNDER))
  await rejects(editPersonRecord(store, viewOf(store, adapted, FOUNDER), saved.id, { lifecycle_stage: "contact" }, ctx(FOUNDER)), 409)
})

// ── 5. The cold-gate lock ────────────────────────────────────────────────────────────────────────────────────

test("cold lock: a prospected Person's source, country and location cannot change; other fields can", async () => {
  const store = new MemoryStore()
  const adapted = [adaptLead(LEAD({ source: "prospected", country: "US", location: "Austin, TX" }))]
  const view = viewOf(store, adapted, FOUNDER)
  const id = view.people[0].id
  for (const edit of [{ source: "web" as const }, { country: "CA" }, { location: "Toronto, ON" }]) {
    await rejects(editPersonRecord(store, view, id, edit, ctx(FOUNDER)), 403, "jurisdiction_locked")
  }
  assert.equal(store.writes, 0)
  const ok = await editPersonRecord(store, view, id, { title: "VP Marketing" }, ctx(FOUNDER))
  assert.equal(ok.source, "prospected")
  assert.equal(ok.country, "US")
})

// ── 6. Personal stays private; every edit is logged ─────────────────────────────────────────────────────────

test("log: every edit is a triaged record_edit Activity with before and after, carrying the record's visibility", async () => {
  const store = new MemoryStore()
  const friend = await storedPersonal(store)
  await editPersonRecord(store, viewOf(store, [], FOUNDER), friend.id, { phones: ["210-555-0199"] }, ctx(FOUNDER))
  const acts = [...store.activities.values()].filter((a) => a.type === "record_edit")
  assert.equal(acts.length, 1)
  assert.equal(acts[0].visibility, "private", "an edit to a personal contact is as private as the contact")
  assert.deepEqual(acts[0].change?.[0], { field: "phones", before: [], after: ["210-555-0199"], winner: "crm" })
  assert.ok(store.triage.has(acts[0].id), "never reaches the inbox")
  assert.equal(filterViewFor(viewOf(store, [], FOUNDER), STAFF).activities.length, 0, "staff cannot see it")
})

test("personal: a personal contact stays private when edited, and its new organization is private too", async () => {
  const store = new MemoryStore()
  const friend = await storedPersonal(store)
  const edited = await editPersonRecord(
    store,
    viewOf(store, [], FOUNDER),
    friend.id,
    { name: "Friend", links: [{ create: { name: "Friend's Bakery", domain: "bakery.test" }, role: "works_at" }] },
    ctx(FOUNDER),
  )
  assert.equal(edited.visibility, "private")
  const org = [...store.orgs.values()][0]
  assert.equal(org.visibility, "private")
  assert.equal(viewOf(store, [], STAFF).organizations.length, 0)
})

/** A private company, known only through a personal contact who works there, and a business contact not linked to it. */
async function privateCompany(store: MemoryStore, over: Partial<Person> = {}) {
  const friend = await storedPersonal(store)
  await editPersonRecord(
    store,
    viewOf(store, [], FOUNDER),
    friend.id,
    { links: [{ create: { name: "Friend's Bakery", domain: "bakery.test" }, role: "works_at" }] },
    ctx(FOUNDER),
  )
  const bakery = [...store.orgs.values()][0]
  const { id: _id, created_at: _c, updated_at: _u, ...base } = friend
  const pat = await store.createPerson({
    ...base,
    name: "Pat Client",
    emails: ["pat@client.test"],
    source: "web",
    relationship: "business",
    visibility: "business",
    ...over,
  })
  assert.equal(bakery.visibility, "private")
  return { friend, pat, bakery }
}
const link = (organization_id: string) => ({ links: [{ organization_id, role: "client" as const }] })
const seenBy = (store: MemoryStore, viewer: Viewer) => {
  const v = viewOf(store, [], viewer)
  return { orgs: v.organizations.map((o) => o.name), people: v.people.map((p) => p.name).sort(), links: v.affiliations.length }
}

test("private company: linking a business contact opens it to staff, logged, and its personal contact stays hidden", async () => {
  const store = new MemoryStore()
  const { friend, pat, bakery } = await privateCompany(store)
  assert.deepEqual(seenBy(store, STAFF), { orgs: [], people: ["Pat Client"], links: 0 })

  await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, link(bakery.id), ctx(FOUNDER))
  assert.equal(store.orgs.get(bakery.id)?.visibility, "business")
  for (const viewer of [STAFF, FULL_ADMIN]) {
    // The company and Pat's link show. The friend, their link and every activity that names them do not.
    assert.deepEqual(seenBy(store, viewer), { orgs: ["Friend's Bakery"], people: ["Pat Client"], links: 1 })
    const shown = JSON.stringify(viewOf(store, [], viewer))
    for (const secret of [friend.id, friend.name, friend.emails[0]]) assert.ok(!shown.includes(secret), `${secret} is shown to staff`)
  }
  assert.equal(store.people.get(friend.id)?.relationship, "personal")

  const log = [...store.activities.values()].filter((a) => a.organization_id === bakery.id && a.change?.some((c) => c.field === "visibility"))
  assert.equal(log.length, 1)
  assert.deepEqual(log[0].change?.[0], { field: "visibility", before: "private", after: "business", winner: "crm" })
  assert.ok(store.triage.has(log[0].id), "never an inbox arrival")
})

test("private company: adding it by its web address, as the founder, opens it too", async () => {
  const store = new MemoryStore()
  const { pat, bakery } = await privateCompany(store)
  await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, { links: [{ create: { name: "Bakery", domain: "bakery.test" }, role: "client" }] }, ctx(FOUNDER))
  assert.equal(store.orgs.size, 1)
  assert.equal(store.orgs.get(bakery.id)?.visibility, "business")
})

test("private company: making its personal contact business opens it", async () => {
  const store = new MemoryStore()
  const { friend, bakery } = await privateCompany(store)
  await editPersonRecord(store, viewOf(store, [], FOUNDER), friend.id, { relationship: "business" }, ctx(FOUNDER))
  assert.equal(store.orgs.get(bakery.id)?.visibility, "business")
})

/** Everything the edit form sends on every save (components/admin/people/PeopleWorkspace.tsx), changed or not. */
const formSave = (p: Person, links: Array<{ organization_id: string; role: "client" | "works_at" }>, over: Partial<Person> = {}) => {
  const q = { ...p, ...over }
  return { name: q.name, emails: q.emails, phones: q.phones, title: q.title ?? "", lifecycle_stage: q.lifecycle_stage, roles: q.roles, relationship: q.relationship, links }
}

test("private company: saving the form with a phone number changed does not open one linked before; linking it again does", async () => {
  const store = new MemoryStore()
  const { pat, bakery } = await privateCompany(store)
  const other = await store.createOrganization({ name: "Other Co", domain: "other.test", roles: [], visibility: "business", legacy_refs: [] })
  for (const id of [bakery.id, other.id]) await store.createAffiliation({ person_id: pat.id, organization_id: id, role: "client", active: true })
  const links = [bakery.id, other.id].map((organization_id) => ({ organization_id, role: "client" as const }))
  const save = (edit: ReturnType<typeof formSave>) => editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, edit, ctx(FOUNDER))
  const state = () => store.orgs.get(bakery.id)?.visibility

  await save(formSave(pat, links))
  await save(formSave(pat, links, { phones: ["210-555-0199"] }))
  assert.equal(store.people.get(pat.id)?.phones[0], "210-555-0199")
  assert.equal(state(), "private", "a phone number")
  await save(formSave(pat, links.slice(0, 1), { phones: ["210-555-0199"] }))
  assert.equal(state(), "private", "another company's link ending")
  await save(formSave(pat, [], { phones: ["210-555-0199"] }))
  assert.equal(state(), "private", "its own link ending")
  await save(formSave(pat, links.slice(0, 1), { phones: ["210-555-0199"] }))
  assert.equal(state(), "business", "linked again")
})

test("private company: it stays private for a personal contact and a restricted one", async () => {
  for (const over of [{ relationship: "personal", visibility: "private" }, { visibility: "restricted" }] as Array<Partial<Person>>) {
    const store = new MemoryStore()
    const { pat, bakery } = await privateCompany(store, over)
    await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, link(bakery.id), ctx(FOUNDER))
    assert.equal(store.orgs.get(bakery.id)?.visibility, "private", JSON.stringify(over))
  }
})

test("private company: the stored contact decides, so one made personal a moment ago does not open it from an older view", async () => {
  const store = new MemoryStore()
  const { pat, bakery } = await privateCompany(store)
  const older = viewOf(store, [], FOUNDER)
  await store.updatePerson(pat.id, { relationship: "personal", visibility: "private" })
  await editPersonRecord(store, older, pat.id, link(bakery.id), ctx(FOUNDER))
  assert.equal(store.orgs.get(bakery.id)?.visibility, "private")
})

test("private company: once open, a contact made personal or restricted again is named nowhere staff can read", async () => {
  for (const later of [{ relationship: "personal" }, { visibility: "restricted" }] as const) {
    const store = new MemoryStore()
    const { pat, bakery } = await privateCompany(store)
    await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, link(bakery.id), ctx(FOUNDER))
    await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, later, ctx(FOUNDER))
    const shown = JSON.stringify(viewOf(store, [], STAFF))
    assert.ok(shown.includes("Visible to staff"), "the company and its log entry are still there")
    for (const secret of [pat.id, pat.name, pat.emails[0]]) assert.ok(!shown.includes(secret), `${secret} is shown to staff (${JSON.stringify(later)})`)
  }
})

test("private company: when the write that opens it fails, the founder is told, it stays private, and linking again opens it", async () => {
  const store = new MemoryStore()
  const { pat, bakery } = await privateCompany(store)
  const real = store.updateOrganization.bind(store)
  store.updateOrganization = async () => {
    throw new Error("unavailable")
  }
  // The message names no company: an assistant acting for him may be the one that reads it.
  await assert.rejects(editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, link(bakery.id), ctx(FOUNDER)), (e: Error & { status?: number }) => e.status === 502 && !e.message.includes(bakery.name))
  assert.equal(store.orgs.get(bakery.id)?.visibility, "private")
  assert.ok(![...store.activities.values()].some((a) => a.summary?.startsWith("Visible to staff")), "nothing says it opened")
  store.updateOrganization = real
  await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, { links: [] }, ctx(FOUNDER))
  await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, link(bakery.id), ctx(FOUNDER))
  assert.equal(store.orgs.get(bakery.id)?.visibility, "business")
})

test("private company: staff and full admins cannot open one, by its id or its web address", async () => {
  for (const viewer of [STAFF, FULL_ADMIN]) {
    const store = new MemoryStore()
    const { pat, bakery } = await privateCompany(store)
    await rejects(editPersonRecord(store, viewOf(store, [], viewer), pat.id, link(bakery.id), ctx(viewer)), 404)
    await editPersonRecord(store, viewOf(store, [], viewer), pat.id, { links: [{ create: { name: "Bakery", domain: "bakery.test" }, role: "client" }] }, ctx(viewer))
    assert.equal(store.orgs.get(bakery.id)?.visibility, "private")
    assert.deepEqual(seenBy(store, viewer).orgs, [])
    const shown = JSON.stringify(viewOf(store, [], viewer))
    for (const secret of [bakery.name, bakery.id]) assert.ok(!shown.includes(secret), `${secret} is shown after they typed its website`)
  }
})

/** What this viewer reads in the record_edit entries on one contact. */
const historyOf = (store: MemoryStore, viewer: Viewer, personId: string) =>
  viewOf(store, [], viewer).activities.filter((a) => a.person_id === personId && a.type === "record_edit")

test("private company: ending its link on a contact others can see does not name it in the contact's history", async () => {
  for (const [over, reader] of [[{}, STAFF], [{ visibility: "restricted" }, FULL_ADMIN]] as Array<[Partial<Person>, Viewer]>) {
    const store = new MemoryStore()
    const { pat, bakery } = await privateCompany(store, over)
    const other = await store.createOrganization({ name: "Other Co", domain: "other.test", roles: [], visibility: "business", legacy_refs: [] })
    // A link made before the founder's link opened a company: Pat is business and the company is still private.
    for (const id of [bakery.id, other.id]) await store.createAffiliation({ person_id: pat.id, organization_id: id, role: "client", active: true })
    await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, { links: [] }, ctx(FOUNDER))

    const [entry] = historyOf(store, reader, pat.id)
    assert.deepEqual(entry.change?.map((c) => [c.field, c.before]).sort(), [["link_ended", "Other Co (client)"], ["link_ended", "a company (client)"]])
    const shown = JSON.stringify(viewOf(store, [], reader))
    for (const secret of [bakery.name, bakery.id, "bakery.test"]) assert.ok(!shown.includes(secret), `${secret} is shown (${JSON.stringify(over)})`)
    // The ended link itself is kept, so the founder can still tell which company it was.
    assert.ok([...store.affs.values()].some((a) => a.organization_id === bakery.id && a.person_id === pat.id && a.active === false))
  }
})

test("private company: a link that leaves it private does not name it either: a restricted contact, or a new role", async () => {
  const store = new MemoryStore()
  const { pat, bakery } = await privateCompany(store, { visibility: "restricted" })
  await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, link(bakery.id), ctx(FOUNDER))
  assert.equal(store.orgs.get(bakery.id)?.visibility, "private")
  assert.ok(historyOf(store, FULL_ADMIN, pat.id).length > 0)
  assert.ok(!JSON.stringify(viewOf(store, [], FULL_ADMIN)).includes(bakery.name), "a full admin reads it on the restricted contact")

  const second = new MemoryStore()
  const b = await privateCompany(second)
  await second.createAffiliation({ person_id: b.pat.id, organization_id: b.bakery.id, role: "client", active: true })
  await editPersonRecord(second, viewOf(second, [], FOUNDER), b.pat.id, { links: [{ organization_id: b.bakery.id, role: "works_at" }] }, ctx(FOUNDER))
  assert.equal(second.orgs.get(b.bakery.id)?.visibility, "private", "a new role is not a new link")
  assert.ok(historyOf(second, STAFF, b.pat.id).length > 0)
  assert.ok(!JSON.stringify(viewOf(second, [], STAFF)).includes(b.bakery.name), "staff read it on the business contact")
})

test("private company: it is still named where only the founder reads, and once it opens", async () => {
  const store = new MemoryStore()
  const { friend, pat, bakery } = await privateCompany(store)
  await editPersonRecord(store, viewOf(store, [], FOUNDER), friend.id, { links: [] }, ctx(FOUNDER))
  assert.ok(JSON.stringify(historyOf(store, FOUNDER, friend.id)).includes(`${bakery.name} (works_at)`), "a personal contact's own history")
  await editPersonRecord(store, viewOf(store, [], FOUNDER), pat.id, link(bakery.id), ctx(FOUNDER))
  assert.deepEqual(historyOf(store, STAFF, pat.id)[0].change?.map((c) => c.after), [`${bakery.name} (client)`])
})

test("history: an entry stored with a private company's name is shown without it to anyone but the founder, and is not rewritten", async () => {
  const store = new MemoryStore()
  const { pat, bakery } = await privateCompany(store)
  const other = await store.createOrganization({ name: "Other Co (Texas)", domain: "other.test", roles: [], visibility: "business", legacy_refs: [] })
  await logEdit(
    store,
    { actor: "editor@example.test", now: () => AT },
    { person: pat },
    [
      { field: "link_ended", before: `${bakery.name} (client)`, after: null, winner: "crm" },
      { field: "link_added", before: null, after: `${bakery.name} (works_at)`, winner: "crm" },
      { field: "link_added", before: null, after: `${other.name} (client)`, winner: "crm" },
      { field: "title", before: "Buyer (old)", after: "Buyer", winner: "crm" },
    ],
    "Edited: link_ended, link_added, title",
  )
  const stored = structuredClone([...store.activities.values()])
  const read = (viewer: Viewer) => historyOf(store, viewer, pat.id)[0].change?.map((c) => c.before ?? c.after)
  // The other company was renamed since: it is still one they may see, so its old name stays.
  await editOrganizationRecord(store, viewOf(store, [], FOUNDER), other.id, { name: "Other Company" }, ctx(FOUNDER))
  for (const viewer of [STAFF, FULL_ADMIN]) {
    assert.deepEqual(read(viewer), ["a company (client)", "a company (works_at)", "Other Co (Texas) (client)", "Buyer (old)"])
    assert.ok(!JSON.stringify(viewOf(store, [], viewer)).includes(bakery.name))
  }
  assert.deepEqual(read(FOUNDER), [`${bakery.name} (client)`, `${bakery.name} (works_at)`, "Other Co (Texas) (client)", "Buyer (old)"])
  assert.deepEqual([...store.activities.values()].slice(0, stored.length), stored, "the stored entries are as they were")

  // The same in the Lookup, where the contact's history goes with them.
  await store.setLookupMark("person", pat.id, { at: AT, by: "editor@example.test", reason: "marked", via: "admin", before: { ended_links: [] } })
  const inLookup = (viewer: Viewer) => {
    const whole = assembleCoreView({ people: [...store.people.values()], organizations: [...store.orgs.values()], affiliations: [], activities: [...store.activities.values()] }, [], new Set(store.triage.keys()))
    return JSON.stringify(lookupViewFor(whole, viewer).activities)
  }
  assert.ok(!inLookup(STAFF).includes(bakery.name))
  assert.ok(inLookup(FOUNDER).includes(bakery.name))
  await store.setLookupMark("person", pat.id, null)

  // Renamed, the private company's old name is still not theirs to read; once it opens, it is.
  await store.updateOrganization(bakery.id, { name: "Bakery Two" })
  assert.deepEqual(read(STAFF)?.slice(0, 2), ["a company (client)", "a company (works_at)"])
  await store.updateOrganization(bakery.id, { name: bakery.name, visibility: "business" })
  assert.deepEqual(read(STAFF)?.slice(0, 2), [`${bakery.name} (client)`, `${bakery.name} (works_at)`])
})

test("history: a company whose website came from a contact who moved names that contact only to those who may see them", async () => {
  const cleared = async (over: Partial<Person>) => {
    const store = new MemoryStore()
    const adapted = [adaptClient(CLIENT)]
    const view = viewOf(store, adapted, FOUNDER)
    const pat = await editPersonRecord(store, view, view.people[0].id, over, ctx(FOUNDER))
    await editPersonRecord(store, viewOf(store, adapted, FOUNDER), pat.id, { links: [{ create: { name: "Second Devices", domain: "seconddevices.test" }, role: "works_at" }] }, ctx(FOUNDER))
    const entry = [...store.activities.values()].find((a) => a.summary?.startsWith("Domain cleared"))
    assert.ok(entry, "the entry was written")
    const seen = (viewer: Viewer) => viewOf(store, adapted, viewer).activities.find((a) => a.id === entry.id)?.summary
    return { store, pat, entry, seen }
  }
  const named = "Domain cleared: it came from Pat Doe's email, and Pat Doe moved to another organization"
  const unnamed = "Domain cleared: it came from a contact's email, and a contact moved to another organization"
  const open = await cleared({ title: "Producer" })
  assert.deepEqual([open.entry.summary, open.seen(STAFF)], [named, named])
  // Restricted or personal since: the stored entry still names them, and what staff read does not.
  for (const over of [{ visibility: "restricted" }, { relationship: "personal", visibility: "private" }] as Partial<Person>[]) {
    await open.store.updatePerson(open.pat.id, over)
    assert.equal(open.seen(STAFF), unnamed, JSON.stringify(over))
    assert.equal(open.seen(FOUNDER), named)
  }
  // Already so when it was written: it is not named there at all.
  const hidden = await cleared({ visibility: "restricted" })
  assert.equal(hidden.entry.summary, unnamed)
})

test("links: a website held by a private company in the Lookup is refused without saying so, except to the founder", async () => {
  const store = new MemoryStore()
  const { pat, bakery } = await privateCompany(store)
  await store.setLookupMark("organization", bakery.id, { at: AT, by: "editor@example.test", reason: "not-tied", via: "cleanup", before: { ended_links: [] } })
  const add = (viewer: Viewer) => editPersonRecord(store, viewOf(store, [], viewer), pat.id, { links: [{ create: { name: "Bakery", domain: "bakery.test" }, role: "client" }] }, ctx(viewer))
  await assert.rejects(add(STAFF), (e: unknown) => e instanceof CoreRuleError && e.status === 409 && e.message === WEBSITE_NOT_USABLE && !e.code)
  await assert.rejects(add(FOUNDER), (e: unknown) => e instanceof CoreRuleError && e.code === "in_lookup")
})

test("links: a new company whose website belongs to a company in the Lookup is refused, and nothing is linked", async () => {
  const store = new MemoryStore()
  const friend = await storedPersonal(store)
  const org = await store.createOrganization({ name: "Old Bakery", domain: "bakery.test", roles: [], visibility: "business", legacy_refs: [] })
  await store.setLookupMark("organization", org.id, { at: AT, by: "editor@example.test", reason: "not-tied", via: "cleanup", before: { ended_links: [] } })
  await assert.rejects(
    editPersonRecord(store, viewOf(store, [], FOUNDER), friend.id, { links: [{ create: { name: "Bakery", domain: "bakery.test" }, role: "works_at" }] }, ctx(FOUNDER)),
    (e: unknown) => e instanceof CoreRuleError && e.status === 409 && e.code === "in_lookup",
  )
  assert.equal(store.affs.size, 0)
  assert.equal(store.orgs.size, 1)
})

test("google: an edit to a synced Person's address-book fields updates its address book and is stamped for latest edit wins", async () => {
  const store = new MemoryStore()
  const friend = await storedPersonal(store)
  store.people.set(friend.id, {
    ...friend,
    address_book: {
      name: { given: "Old", family: "Friend" },
      nicknames: [],
      emails: [{ value: "friend@example.test", type: "home" }],
      phones: [],
      addresses: [],
      events: [],
      urls: [],
      relations: [],
      custom_fields: [],
      labels: [],
      organizations: [],
    },
  })
  const edited = await editPersonRecord(
    store,
    viewOf(store, [], FOUNDER),
    friend.id,
    { emails: ["friend@example.test", "friend.work@example.test"] },
    ctx(FOUNDER),
  )
  assert.deepEqual(edited.address_book?.emails, [
    { value: "friend@example.test", type: "home" },
    { value: "friend.work@example.test", type: undefined },
  ])
  assert.ok(edited.address_book_edited_at, "stamped, so latest edit wins and the sync can write it back")
})

test("emails: an address another Person holds is refused", async () => {
  const store = new MemoryStore()
  await storedPersonal(store)
  const view = viewOf(store, [adaptLead(LEAD())], FOUNDER)
  const lead = view.people.find((p) => p.read_only) as Person
  await assert.rejects(editPersonRecord(store, view, lead.id, { emails: ["friend@example.test"] }, ctx(FOUNDER)), /held/)
})

// ── 7. The founder's case: move a client contact to a new Organization on his own domain ────────────────────

test("move: a client contact moves to a new Organization on his domain; the client keeps its name and loses that domain", async () => {
  const store = new MemoryStore()
  const adapted = [adaptClient(CLIENT)]
  const view = viewOf(store, adapted, FOUNDER)
  const client = view.organizations[0]
  assert.equal(client.domain, "seconddevices.test", "the client row's domain came from its contact's email")
  const pat = view.people[0]

  const saved = await editPersonRecord(
    store,
    view,
    pat.id,
    { links: [{ create: { name: "Second Devices", domain: "seconddevices.test" }, role: "client", title: "Director" }] },
    ctx(FOUNDER),
  )

  const after = viewOf(store, adapted, FOUNDER)
  assert.equal(after.people.length, 1, "Pat shows once")
  const byName = new Map(after.organizations.map((o) => [o.name, o]))
  assert.equal(byName.get("Second Devices")?.domain, "seconddevices.test")
  assert.equal(byName.get("First Foundation (a note)")?.domain, undefined, "the client keeps its name, without Pat's domain")
  const links = after.affiliations.filter((a) => a.person_id === saved.id)
  assert.equal(links.length, 1)
  assert.equal(links[0].organization_id, byName.get("Second Devices")?.id)
  assert.equal(links[0].title, "Director")
  // Nothing was deleted: the ended link is kept as inactive history.
  assert.ok([...store.affs.values()].some((a) => a.active === false))
  assert.ok([...store.activities.values()].filter((a) => a.type === "record_edit").length >= 2, "the move and the cleared domain are both logged")
})

test("move: linking to a new Organization on a domain already held links to the one that holds it", async () => {
  const store = new MemoryStore()
  const existing: Organization = await store.createOrganization({ name: "Alamo Labs Inc", domain: "alamolabs.test", roles: [], visibility: "business", legacy_refs: [] })
  const view = viewOf(store, [adaptLead(LEAD())], FOUNDER)
  const p = view.people[0]
  await editPersonRecord(store, view, p.id, { links: [{ create: { name: "Alamo", domain: "alamolabs.test" }, role: "works_at" }] }, ctx(FOUNDER))
  assert.equal(store.orgs.size, 1)
  assert.ok([...store.affs.values()].some((a) => a.organization_id === existing.id && a.active))
})

test("organization edit: name, domain, roles, industry and location; a rubric change rescores", async () => {
  const store = new MemoryStore()
  const org = await store.createOrganization({ name: "Acme", roles: [], visibility: "business", legacy_refs: [], icp_fit_score: 0, icp_grade: "D" })
  const saved = await editOrganizationRecord(
    store,
    viewOf(store, [], FOUNDER),
    org.id,
    { name: "Acme Health", domain: "acmehealth.test", roles: ["prospect"], industry: "hospital & health care", location: "San Antonio, TX" },
    ctx(FOUNDER),
  )
  assert.equal(saved.domain, "acmehealth.test")
  assert.deepEqual(saved.roles, ["prospect"])
  assert.ok((saved.icp_fit_score ?? 0) > 0, "rescored on the new industry and location")
  await rejects(editOrganizationRecord(store, viewOf(store, [], FOUNDER), org.id, { name: "" }, ctx(FOUNDER)), 400)
})

test("organization edit: 434's own domain never takes the prospect or client role", async () => {
  const store = new MemoryStore()
  const org = await store.createOrganization({ name: "434 MEDIA", domain: "434media.com", roles: [], visibility: "business", legacy_refs: [] })
  const saved = await editOrganizationRecord(store, viewOf(store, [], FOUNDER), org.id, { roles: ["prospect", "partner"] }, ctx(FOUNDER))
  assert.deepEqual(saved.roles, ["partner"])
})

test("empty: a view with nothing in it has nothing to edit", async () => {
  const store = new MemoryStore()
  await rejects(editPersonRecord(store, assembleCoreView(emptyBundle(), [], new Set()), "nobody", { name: "X" }, ctx(FOUNDER)), 404)
})

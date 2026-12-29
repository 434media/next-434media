/**
 * Offline. People: personal and business (434-context `04 Build/434_Core_Data_Model_Spec.md`, "People: personal and
 * business, and the Google Contacts sync"; interface contract 1.5 §2), against the in-memory store:
 *   1. visibility: `private` is the founder only. Staff, full admins, super admins and agents cannot see it, in any
 *      read path (people, organizations, affiliations, activities, the inbox);
 *   2. staff adds are always business, and staff can neither create nor touch a personal contact;
 *   3. personal contacts never reach a sequence, broadcast or the lead path; promotion makes them business first;
 *   4. clients never revert: no backward move from `customer`, wherever the stage is written;
 *   5. automation never edits address-book fields;
 *   6. latest edit wins, field by field, keeping what it overwrote;
 *   7. a private company (known only through a personal contact) is never returned by an assistant's find, and never
 *      opened by a staff member adding someone by its website or an address there (TSK-168), nor named, nor its id
 *      given, when they add or edit a company with its website (TSK-176). These call the real readers
 *      and routes, with only the sign-in and the store replaced.
 *
 * Run: tsx --test lib/__tests__/core-model-personal.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { NextRequest } from "next/server"
import type { Activity, AddressBook, Organization, Person } from "../../types/core-model"
import { assembleCoreView, type CoreView } from "../core-model/assemble"
import { agentMayUse, canHandlePersonal, canSee, canSetVisibility, companyIsPrivate, effectiveVisibility } from "../core-model/visibility"
import { filterViewFor, type Viewer } from "../core-model/view-filter"
import { companiesMatching, peopleMatching } from "../ask/people-find"
import { canEmail, consentFromSource } from "../core-model/consent"
import { stageMoveRefusal } from "../core-model/lifecycle"
import { emptyAddressBook, mergeLatestEditWins, applyPersonEditToBook, personFieldsFromBook } from "../core-model/address-book"
import {
  CoreRuleError,
  DuplicateError,
  EMAIL_NOT_USABLE,
  WEBSITE_NOT_USABLE,
  automationPatchRefusal,
  duplicateAnswer,
  editPerson,
  ensurePerson,
  mergePeople,
  recordArrival,
  triageActivity,
  type PendingArrivals,
} from "../core-model/service"
import { AT, FakeLeadPath, MemoryStore } from "./helpers/core-memory-store"
import { stubModule } from "./helpers/stub-module"

const ROOT = join(__dirname, "..", "..")
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8")
const COHORTS: never[] = []

const STAFF = { role: "crm_only" as const }
const INTERN = { role: "intern" as const }
const FULL_ADMIN = { role: "full_admin" as const }
const SUPER_ADMIN = { role: "crm_super_admin" as const, superAdmin: true }
const FOUNDER = { role: "crm_super_admin" as const, superAdmin: true, founder: true }

async function personalPerson(store: MemoryStore, email = "friend@example.com") {
  const { person } = await ensurePerson(store, {
    contact: { name: "Pat Friend", email, phone: "210-555-0142" },
    source: "google_contacts",
    at: AT,
    relationship: "personal",
    allowPrivate: true,
  })
  return person
}

// ── 1. Visibility ───────────────────────────────────────────────────────────────────────────────────────────────

test("visibility: private is the founder only; staff, interns, full admins and super admins cannot see it", () => {
  for (const viewer of [STAFF, INTERN, FULL_ADMIN, SUPER_ADMIN, {}]) {
    assert.equal(canSee({ visibility: "private" }, viewer), false, JSON.stringify(viewer))
  }
  assert.equal(canSee({ visibility: "private" }, FOUNDER), true)
  // The founder still sees business and restricted records.
  assert.equal(canSee({ visibility: "restricted" }, FOUNDER), true)
  assert.equal(canSee({ visibility: "business" }, STAFF), true)
})

test("visibility: a personal record is private whatever its stored visibility says (fails safe)", () => {
  assert.equal(effectiveVisibility({ relationship: "personal", visibility: "business" }), "private")
  assert.equal(canSee({ relationship: "personal", visibility: "business" }, FULL_ADMIN), false)
  assert.equal(canSee({ relationship: "personal" }, FOUNDER), true)
})

test("visibility: only the founder may set private or handle personal contacts", () => {
  assert.equal(canSetVisibility(SUPER_ADMIN, "private"), false)
  assert.equal(canSetVisibility(FOUNDER, "private"), true)
  assert.equal(canSetVisibility(FULL_ADMIN, "restricted"), true)
  assert.equal(canHandlePersonal(SUPER_ADMIN), false)
  assert.equal(canHandlePersonal(FOUNDER), true)
})

test("visibility: agents read a personal contact only to suggest promotion to the founder, never to contact, edit or share", () => {
  const personal = { relationship: "personal" as const, visibility: "private" as const }
  assert.equal(agentMayUse(personal, "suggest_promotion", FOUNDER), true)
  for (const purpose of ["read", "contact", "edit", "share"] as const) assert.equal(agentMayUse(personal, purpose, FOUNDER), false)
  // Acting for anyone else, not even the suggestion.
  assert.equal(agentMayUse(personal, "suggest_promotion", SUPER_ADMIN), false)
  assert.equal(agentMayUse({ relationship: "business", visibility: "business" }, "contact", STAFF), true)
})

test("visibility: the search an assistant uses never returns a personal contact, even to one asking for the founder", () => {
  const person = (id: string, over: Partial<Person>) =>
    ({ id, name: `Sam ${id}`, title: "Baker", emails: [`${id}@bakery.test`], lifecycle_stage: "contact", relationship: "business", visibility: "business", ...over }) as Person
  const people = [
    person("friend", { relationship: "personal", visibility: "private" }),
    // One field wrong still hides the contact.
    person("mislabeled", { relationship: "personal", visibility: "business" }),
    person("client", { lifecycle_stage: "customer" }),
    person("vip", { visibility: "restricted" }),
  ]
  // By name, title, whole email and part of one: every field the search reads.
  for (const q of ["sam", "Baker", "bakery.test", "  SAM "]) {
    assert.deepEqual(peopleMatching(people, q, FOUNDER, 10).map((p) => p.id), ["client", "vip"], q)
    assert.deepEqual(peopleMatching(people, q, STAFF, 10).map((p) => p.id), ["client"], q)
  }
  for (const q of ["friend@bakery.test", "Sam friend", "mislabeled"]) assert.deepEqual(peopleMatching(people, q, FOUNDER, 10), [], q)
  // A hidden contact never uses up a place in the list, so its absence cannot be counted.
  assert.deepEqual(peopleMatching(people, "sam", FOUNDER, 2).map((p) => p.id), ["client", "vip"])
  assert.deepEqual(peopleMatching(people, "client@", FOUNDER, 10), [{ id: "client", name: "Sam client", title: "Baker", email: "client@bakery.test", stage: "customer", stored: true }])
})

test("visibility: the Ask panel and the connector search people and companies only through those searches", () => {
  const server = read("lib/ask/server.ts")
  assert.match(server, /out\.people = peopleMatching\(view\.people, q, viewer, LIMIT\)/)
  assert.equal(server.match(/view\.people/g)?.length, 1, "no other read of the people list in lib/ask/server.ts")
  assert.match(server, /out\.organizations = companiesMatching\(view\.organizations, q, viewer, LIMIT\)/)
  assert.equal(server.match(/view\.organizations/g)?.length, 1, "nor of the companies")
  assert.match(read("app/api/434/mcp/route.ts"), /liveAskData\(session, await viewerOf\(session\)\)/)
})

/** Who is signed in, and the CRM they reach, for the tests that call the real readers and routes (7). */
const at = { session: {} as Record<string, unknown>, store: new MemoryStore() }
process.env.ADMIN_FOUNDER_EMAIL = "founder@example.com"
const SIGNED_IN = {
  founder: { email: "founder@example.com", name: "Founder", role: "crm_super_admin", emailVerified: true },
  staff: { email: "staff@example.com", name: "Staff", role: "crm_only", emailVerified: true },
  fullAdmin: { email: "admin@example.com", name: "Admin", role: "full_admin", emailVerified: true },
}
const wholeView = (store: MemoryStore) =>
  assembleCoreView(
    { people: [...store.people.values()], organizations: [...store.orgs.values()], affiliations: [...store.affs.values()], activities: [...store.activities.values()] },
    [],
    new Set(store.triage.keys()),
  )
stubModule(require.resolve("../auth"), {
  requireAdmin: async () => ({ session: at.session }),
  requireFullAdmin: async () => (at.session.role === "crm_only" ? { error: "Forbidden", status: 403 } : { session: at.session }),
  isCrmSuperAdmin: async (email: string) => email === SIGNED_IN.founder.email,
  hasFullAdmin: async () => false,
  canAccessSection: () => true,
})
// `__esModule`: these two are loaded with a dynamic import, which otherwise sees only a default export.
const visibleView = async (viewer: Viewer) => filterViewFor(wholeView(at.store), viewer)
const READ = require.resolve("../core-model/read")
/** The real module's own functions, loaded when a detail route first asks, by when everything under it is replaced. */
const realRead = () => {
  const stub = require.cache[READ]
  delete require.cache[READ]
  try {
    return createRequire(__filename)(READ) as typeof import("../core-model/read")
  } finally {
    require.cache[READ] = stub
  }
}
stubModule(READ, {
  __esModule: true,
  getVisibleCoreView: visibleView,
  rebuildVisibleCoreView: visibleView,
  personDetail: (view: CoreView, id: string) => realRead().personDetail(view, id),
  organizationDetail: (view: CoreView, id: string) => realRead().organizationDetail(view, id),
})
stubModule(require.resolve("../core-model/firestore-store"), {
  __esModule: true,
  get firestoreCoreStore() {
    return at.store
  },
})
stubModule(require.resolve("../firestore-icp-cohorts"), { listIcpCohorts: async () => COHORTS })
stubModule(require.resolve("../google-contacts/server"), { pendingArrivals: {}, listArrivalActivities: async () => [] })

/** A company known only through the founder's personal contact, beside two he and an assistant may both name. */
async function crmWithPrivateCompany() {
  const store = new MemoryStore()
  const friend = await personalPerson(store)
  const make = (name: string, domain: string, visibility: Organization["visibility"]) => store.createOrganization({ name, domain, industry: "Baking", roles: [], visibility, legacy_refs: [] })
  const bakery = await make("Friend's Bakery", "bakery.test", "private")
  await store.createAffiliation({ person_id: friend.id, organization_id: bakery.id, role: "works_at", active: true })
  return { store, friend, bakery, supply: await make("Bakery Supply", "supply.test", "business"), vault: await make("Bakery Vault", "vault.test", "restricted") }
}

test("visibility: an assistant's find never returns a private company, even to one asking for the founder", async () => {
  const { liveAskData } = await import("../ask/server")
  const { store, bakery } = await crmWithPrivateCompany()
  at.store = store
  const find = async (viewer: Viewer, q: string) =>
    (await liveAskData(SIGNED_IN.founder as never, viewer).find(q, ["people", "organizations"])) as { people: unknown[]; organizations: { name: string }[] }
  // By name, website, part of one, and industry: every field the search reads.
  for (const q of ["bakery", " BAKERY ", "baking"]) {
    assert.deepEqual((await find(FOUNDER, q)).organizations.map((o) => o.name).sort(), ["Bakery Supply", "Bakery Vault"], q)
    assert.deepEqual((await find(STAFF, q)).organizations.map((o) => o.name), ["Bakery Supply"], q)
  }
  // Asked for by its own name or website, the answer is the one a company that does not exist gets: no count, no note.
  const nothing = await find(FOUNDER, "no such company")
  for (const q of ["friend's bakery", "bakery.test"]) assert.deepEqual(await find(FOUNDER, q), nothing, q)
  // The founder's own view, which the admin's pages read, still holds it.
  assert.ok(filterViewFor(wholeView(store), FOUNDER).organizations.some((o) => o.id === bakery.id))
})

test("visibility: that search leaves out a company whose visibility cannot be read, and gives up no place in the list", () => {
  const org = (id: string, visibility: unknown) => ({ id, name: `Bakery ${id}`, domain: `${id}.test`, icp_grade: "B", visibility }) as unknown as Organization
  const orgs = [org("private", "private"), org("missing", undefined), org("garbled", "Private "), org("a", "business"), org("b", "restricted")]
  assert.deepEqual(companiesMatching(orgs, "bakery", FOUNDER, 2).map((o) => o.id), ["a", "b"])
  assert.deepEqual(companiesMatching(orgs, "bakery", STAFF, 10), [{ id: "a", name: "Bakery a", domain: "a.test", fit: "B" }])
  for (const none of [undefined, null, {}, { visibility: "private" }]) assert.equal(companyIsPrivate(none), true, JSON.stringify(none))
  for (const visibility of ["business", "restricted"]) assert.equal(companyIsPrivate({ visibility }), false, visibility)
})

test("visibility: a stored company whose visibility cannot be read is read as private; one with none stored keeps the default", async () => {
  const stored: Record<string, unknown> = {}
  stubModule(require.resolve("../firebase-admin"), {
    getDb: () => ({ collection: () => ({ doc: (id: string) => ({ get: async () => ({ id, exists: true, data: () => ({ name: "Quiet Example Co", ...stored }) }) }) }) }),
  })
  const { getOrganization } = await import("../firestore-organizations")
  for (const [value, reads] of [["Private ", "private"], ["", "private"], [null, "private"], [7, "private"], ["private", "private"], ["restricted", "restricted"], ["business", "business"], [undefined, "business"]] as const) {
    stored.visibility = value
    assert.equal((await getOrganization("o1"))?.visibility, reads, JSON.stringify(value))
  }
})

test("visibility: the read filter removes private people with their links and activities, and private phone arrivals", async () => {
  const store = new MemoryStore()
  const friend = await personalPerson(store)
  const { person: client } = await ensurePerson(store, { contact: { name: "Ana", email: "ana@alamolabs.example" }, source: "web", at: AT })
  const arrival: Activity = {
    id: "gc:abc",
    type: "google_contact",
    source: "google_contacts",
    occurred_at: AT,
    contact: { name: "New Friend", phone: "210-555-0199" },
    summary: "Added on the phone",
    relationship: "personal",
    visibility: "private",
    read_only: true,
    triaged: false,
    created_at: AT,
  }
  const view = {
    people: [friend, client],
    organizations: [],
    affiliations: [
      { id: "a1", person_id: friend.id, organization_id: "o1", role: "works_at" as const, active: true, created_at: AT, updated_at: AT },
    ],
    activities: [
      { ...arrival, id: "x1", person_id: friend.id, visibility: undefined, relationship: undefined, read_only: false },
      { ...arrival, id: "x2", person_id: client.id, visibility: "business" as const, relationship: undefined },
      arrival,
    ],
  }
  for (const viewer of [STAFF, FULL_ADMIN, SUPER_ADMIN]) {
    const v = filterViewFor(view, viewer)
    assert.deepEqual(v.people.map((p) => p.id), [client.id])
    assert.equal(v.affiliations.length, 0)
    assert.deepEqual(v.activities.map((a) => a.id), ["x2"], "the friend's activity and the private arrival are hidden")
  }
  const f = filterViewFor(view, FOUNDER)
  assert.equal(f.people.length, 2)
  assert.equal(f.activities.length, 3)
})

test("visibility: every core read path goes through the filter, and the viewer's founder flag comes from the founder guard", () => {
  const read_ = read("lib/core-model/read.ts")
  assert.match(read_, /filterViewFor\(await getCoreView\(\), viewer\)/)
  assert.match(read("lib/core-model/route-helpers.ts"), /founder: founderDecision\(session, founderEmails\(\)\)\.allowed/)
  for (const route of [
    "app/api/admin/core/people/route.ts",
    "app/api/admin/core/people/[id]/route.ts",
    "app/api/admin/core/organizations/route.ts",
    "app/api/admin/core/organizations/[id]/route.ts",
    "app/api/admin/core/inbox/route.ts",
    "app/api/admin/core/inbox/[activityId]/triage/route.ts",
  ]) {
    const src = read(route)
    assert.match(src, /getVisibleCoreView\(/, `${route} reads through the visibility filter`)
    assert.doesNotMatch(src, /getCoreView\(\)/, `${route} never reads the unfiltered view`)
  }
  // Nothing outside the core model and the sync reads the stored people directly.
  const offenders = walk(join(ROOT, "app")).concat(walk(join(ROOT, "lib")))
    .filter((f) => !f.includes("__tests__") && !f.includes("/lib/core-model/") && !f.includes("/lib/google-contacts/"))
    .filter((f) => !/lib\/firestore-(people|activities|organizations|affiliations)\.ts$/.test(f))
    .filter((f) => /from ["']@\/lib\/firestore-people["']|getCoreView\(/.test(readFileSync(f, "utf-8")))
  assert.deepEqual(offenders.map((f) => f.slice(ROOT.length + 1)), [])
})

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (n === "node_modules" || n.startsWith(".")) return []
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : []
  })
}

// ── 2. Staff and personal contacts ──────────────────────────────────────────────────────────────────────────────

test("staff: cannot add a personal contact; the add route makes staff adds business", async () => {
  const store = new MemoryStore()
  await assert.rejects(
    ensurePerson(store, { contact: { name: "X", email: "x@example.com" }, source: "manual", at: AT, relationship: "personal" }),
    CoreRuleError,
  )
  assert.equal(store.writes, 0)
  const route = read("app/api/admin/core/people/route.ts")
  assert.match(route, /canHandlePersonal\(viewer\) && stage === "contact" && body\.relationship !== "business" \? "personal" : "business"/)
  assert.match(route, /Only the founder can add a personal contact/)
})

test("staff: an arrival matching a private Person is refused without naming whose the address is, and writes nothing", async () => {
  const store = new MemoryStore()
  await personalPerson(store, "friend@example.com")
  const before = store.writes
  await assert.rejects(
    recordArrival(store, { type: "note", source: "manual", occurred_at: AT, contact: { email: "Friend@Example.com" }, summary: "Note" }, COHORTS),
    (err: unknown) => err instanceof CoreRuleError && err.status === 409 && !/Pat/.test(err.message),
  )
  assert.equal(store.writes, before)
  // The founder may.
  const ok = await recordArrival(
    store,
    { type: "note", source: "manual", occurred_at: AT, contact: { email: "friend@example.com" }, summary: "Note", allowPrivate: true },
    COHORTS,
  )
  assert.equal(ok.activity.visibility, "private", "an activity on a personal Person carries private visibility")
})

const post = (path: string, body: object) => new NextRequest(`https://example.com${path}`, { method: "POST", body: JSON.stringify(body) })

test("staff: adding someone by a private company's website, or an address there, leaves it private; the founder's own add opens it", async () => {
  const people = await import("../../app/api/admin/core/people/route")
  const touches = await import("../../app/api/admin/core/activities/route")
  const doors: Array<[string, () => Promise<Response>]> = [
    ["website", () => people.POST(post("/api/admin/core/people", { name: "Pat Client", company: "The Bakery", website: "https://www.bakery.test/about", notes: "Met at the market", relationship: "business" }))],
    ["email", () => people.POST(post("/api/admin/core/people", { name: "Pat Client", email: "pat@bakery.test", notes: "Met at the market", relationship: "business" }))],
    ["logged note", () => touches.POST(post("/api/admin/core/activities", { type: "note", name: "Pat Client", email: "pat@bakery.test", body: "Met at the market" }))],
  ]
  for (const [door, add] of doors) {
    for (const who of ["staff", "fullAdmin", "founder"] as const) {
      const { store, friend, bakery } = await crmWithPrivateCompany()
      at.store = store
      at.session = SIGNED_IN[who]
      const res = await add()
      const label = `${door}, ${who}`
      assert.equal(res.status, 201, label)
      assert.equal(store.orgs.size, 3, `${label}: no second company`)
      assert.equal(store.orgs.get(bakery.id)?.visibility, who === "founder" ? "business" : "private", label)

      const reply = JSON.stringify(await res.json())
      for (const viewer of [STAFF, FULL_ADMIN]) {
        const seen = filterViewFor(wholeView(store), viewer)
        assert.equal(seen.organizations.some((o) => o.id === bakery.id), who === "founder", label)
        // The person and what was written about them are not lost with the company.
        assert.deepEqual(seen.people.map((p) => p.name), ["Pat Client"], label)
        assert.ok(seen.activities.some((a) => a.body === "Met at the market"), `${label}: the note is still theirs to read`)
        if (who === "founder") continue
        for (const secret of [bakery.name, bakery.id]) assert.ok(!(reply + JSON.stringify(seen)).includes(secret), `${label}: ${secret} is shown`)
      }
      // The link is kept, so the founder sees who was added there.
      const pat = [...store.people.values()].find((p) => p.name === "Pat Client") as Person
      assert.ok([...store.affs.values()].some((a) => a.person_id === pat.id && a.organization_id === bakery.id), label)
      assert.equal(store.people.get(friend.id)?.relationship, "personal")
    }
  }
})

test("staff: an email or a website held by a record they may not see is refused with no id and no word of it; the founder gets the id", async () => {
  const organizations = await import("../../app/api/admin/core/organizations/route")
  const organization = await import("../../app/api/admin/core/organizations/[id]/route")
  const person = await import("../../app/api/admin/core/people/[id]/route")
  const patch = (path: string, body: object) => new NextRequest(`https://example.com${path}`, { method: "PATCH", body: JSON.stringify(body) })
  const params = (id: string) => ({ params: Promise.resolve({ id }) })
  for (const who of ["staff", "fullAdmin", "founder"] as const) {
    const { store, friend, bakery, supply } = await crmWithPrivateCompany()
    const { person: pat } = await ensurePerson(store, { contact: { name: "Pat Client", email: "pat@client.test" }, source: "web", at: AT })
    at.store = store
    at.session = SIGNED_IN[who]
    const doors: Array<[string, string, () => Promise<Response>, string]> = [
      ["add a company", bakery.id, () => organizations.POST(post("/api/admin/core/organizations", { name: "Corner Bakery", website: "https://www.bakery.test/" })), WEBSITE_NOT_USABLE],
      ["edit a company", bakery.id, () => organization.PATCH(patch(`/api/admin/core/organizations/${supply.id}`, { domain: "bakery.test" }), params(supply.id)), WEBSITE_NOT_USABLE],
      ["edit a contact", friend.id, () => person.PATCH(patch(`/api/admin/core/people/${pat.id}`, { emails: ["pat@client.test", "friend@example.com"] }), params(pat.id)), EMAIL_NOT_USABLE],
    ]
    for (const [door, holder, act, refusal] of doors) {
      const res = await act()
      assert.equal(res.status, 409, `${door}, ${who}`)
      const body = await res.json()
      if (who === "founder") assert.equal(body.existing_id, holder, door)
      else assert.deepEqual(body, { error: refusal }, `${door}, ${who}`)
    }
    // One they may see is still pointed at.
    const shown = await organizations.POST(post("/api/admin/core/organizations", { name: "Supply", website: "supply.test" }))
    assert.equal((await shown.json()).existing_id, supply.id, who)
    assert.equal(store.orgs.get(bakery.id)?.visibility, "private", who)
  }
})

test("duplicates: which record holds it is said only to a viewer who may see that record; one that is gone, or no viewer, gets the plain refusal", async () => {
  const { store, bakery, vault } = await crmWithPrivateCompany()
  const ask = (id: string, viewer: Viewer | null) => duplicateAnswer(store, new DuplicateError("held", id, "organization"), viewer)
  const plain = { error: WEBSITE_NOT_USABLE }
  assert.deepEqual(await ask(bakery.id, FOUNDER), { error: "held", existing_id: bakery.id })
  assert.deepEqual(await ask(vault.id, FULL_ADMIN), { error: "held", existing_id: vault.id })
  for (const [id, viewer] of [[bakery.id, FULL_ADMIN], [vault.id, STAFF], ["gone", FOUNDER], [vault.id, null]] as Array<[string, Viewer | null]>) {
    assert.deepEqual(await ask(id, viewer), plain, id)
  }
})

test("a contact or company back from the Lookup: only the founder's replies list the links that move ended", async () => {
  const people = await import("../../app/api/admin/core/people/route")
  const person = await import("../../app/api/admin/core/people/[id]/route")
  const merge = await import("../../app/api/admin/core/people/[id]/merge/route")
  const organizations = await import("../../app/api/admin/core/organizations/route")
  const organization = await import("../../app/api/admin/core/organizations/[id]/route")
  const triage = await import("../../app/api/admin/core/inbox/[activityId]/triage/route")
  const request = (method: string, body?: object) => new NextRequest("https://example.com/api/admin/core", { method, ...(body ? { body: JSON.stringify(body) } : {}) })
  const params = (id: string) => ({ params: Promise.resolve({ id }) })
  for (const who of ["staff", "fullAdmin", "founder"] as const) {
    const { store, friend, bakery, supply } = await crmWithPrivateCompany()
    const { person: pat } = await ensurePerson(store, { contact: { name: "Pat Client", email: "pat@client.test" }, source: "web", at: AT })
    const { person: twin } = await ensurePerson(store, { contact: { name: "Pat Twin", email: "twin@client.test" }, source: "web", at: AT })
    // A phone contact made a moment ago and back in the inbox, linked to the private company.
    const { person: robin, activity } = await recordArrival(store, { type: "google_contact", source: "google_contacts", occurred_at: AT, contact: { name: "Robin", phone: "210-555-0143" }, summary: "Added on the phone", created_by: SIGNED_IN.founder.email, relationship: "business" }, COHORTS)
    await store.createAffiliation({ person_id: robin.id, organization_id: bakery.id, role: "works_at", title: "Night baker", active: true })
    // Moved to the Lookup and brought back by a Cleanup run: each record keeps the mark, with the link it ended.
    for (const [kind, id, link] of [["person", pat.id, { person_id: pat.id, organization_id: bakery.id }], ["organization", supply.id, { person_id: friend.id, organization_id: supply.id }]] as const) {
      await store.setLookupMark(kind, id, { at: AT, by: SIGNED_IN.founder.email, reason: "not-tied", via: "cleanup", before: { ended_links: [{ id: `link-${kind}`, role: "works_at", title: "Night baker", ...link }] } })
      await store.setLookupMark(kind, id, null, { restoredByRun: "run-1" })
    }
    at.store = store
    at.session = SIGNED_IN[who]
    const doors: Array<[string, () => Promise<Response>]> = [
      ["the contacts", () => people.GET(request("GET"))],
      ["a contact", () => person.GET(request("GET"), params(pat.id))],
      ["the companies", () => organizations.GET(request("GET"))],
      ["a company", () => organization.GET(request("GET"), params(supply.id))],
      ["a contact, edited", () => person.PATCH(request("PATCH", { title: "Director" }), params(pat.id))],
      ["a company, edited", () => organization.PATCH(request("PATCH", { location: "San Antonio" }), params(supply.id))],
      ...(who === "staff" ? [] : [["contacts, merged", () => merge.POST(request("POST", { absorb_id: twin.id }), params(pat.id))] as [string, () => Promise<Response>]]),
      ["an arrival, dismissed", () => triage.POST(request("POST", { decision: "dismiss" }), { params: Promise.resolve({ activityId: activity.id }) })],
    ]
    const listed: string[] = []
    for (const [door, act] of doors) {
      const res = await act()
      const text = await res.text()
      assert.equal(res.status, 200, `${door}, ${who}: ${text}`)
      if (text.includes("Night baker")) listed.push(door)
    }
    assert.deepEqual(listed, who === "founder" ? doors.map(([door]) => door) : [], who)
    // What Undo needs is still stored.
    assert.equal(store.people.get(pat.id)?.restored_by_run?.mark.before.ended_links.length, 1, who)
    assert.equal(store.orgs.get(supply.id)?.restored_by_run?.mark.before.ended_links.length, 1, who)
  }
})

test("affiliations route: the founder linking a business contact opens a private company, logged; a restricted contact, or staff, does not", async () => {
  const { POST } = await import("../../app/api/admin/core/affiliations/route")
  for (const [who, visibility, status, opens] of [["founder", "business", 201, true], ["founder", "restricted", 201, false], ["fullAdmin", "business", 404, false], ["staff", "business", 404, false]] as const) {
    const { store, bakery } = await crmWithPrivateCompany()
    const { person: pat } = await ensurePerson(store, { contact: { name: "Pat Client", email: "pat@client.test" }, source: "web", at: AT, visibility })
    at.store = store
    at.session = SIGNED_IN[who]
    const label = `${who}, ${visibility}`
    const res = await POST(post("/api/admin/core/affiliations", { person_id: pat.id, organization_id: bakery.id, role: "client" }))
    assert.equal(res.status, status, label)
    assert.equal(store.orgs.get(bakery.id)?.visibility, opens ? "business" : "private", label)
    const log = [...store.activities.values()].filter((a) => a.organization_id === bakery.id)
    assert.deepEqual(log.map((a) => a.summary), opens ? ["Visible to staff: a business contact was linked"] : [], label)
  }
})

test("staff: a restricted contact opens no private company, whoever adds them", async () => {
  const people = await import("../../app/api/admin/core/people/route")
  for (const who of ["fullAdmin", "founder"] as const) {
    const { store, bakery } = await crmWithPrivateCompany()
    at.store = store
    at.session = SIGNED_IN[who]
    const res = await people.POST(post("/api/admin/core/people", { name: "Pat Client", website: "bakery.test", relationship: "business", visibility: "restricted" }))
    assert.equal(res.status, 201)
    assert.equal(store.orgs.get(bakery.id)?.visibility, "private", who)
  }
})

test("arrivals: a business arrival from the phone still opens the private company its address names, whoever keeps it", async () => {
  const { store, bakery } = await crmWithPrivateCompany()
  const arrival: Activity = {
    id: "gc:pat",
    type: "google_contact",
    source: "google_contacts",
    occurred_at: AT,
    contact: { name: "Pat Client", email: "pat@bakery.test" },
    summary: "Added on the phone",
    relationship: "business",
    visibility: "business",
    read_only: true,
    triaged: false,
    created_at: AT,
  }
  await triageActivity(store, new FakeLeadPath(), { activity: arrival, decision: "save", actor: "staff@example.com" }, COHORTS)
  assert.equal(store.orgs.get(bakery.id)?.visibility, "business")
})

test("staff: cannot triage, save or promote a private arrival; cannot save anything as personal", async () => {
  const store = new MemoryStore()
  const leads = new FakeLeadPath()
  const arrival: Activity = {
    id: "gc:1",
    type: "google_contact",
    source: "google_contacts",
    occurred_at: AT,
    contact: { name: "New Friend", email: "nf@example.com" },
    summary: "Added on the phone",
    relationship: "personal",
    visibility: "private",
    read_only: true,
    triaged: false,
    created_at: AT,
  }
  for (const decision of ["save", "promote", "dismiss"] as const) {
    await assert.rejects(triageActivity(store, leads, { activity: arrival, decision, actor: "staff@example.com" }, COHORTS), CoreRuleError)
  }
  const form: Activity = { ...arrival, id: "f1", source: "web", type: "form_submission", relationship: undefined, visibility: undefined, read_only: false }
  await assert.rejects(
    triageActivity(store, leads, { activity: form, decision: "save", actor: "staff@example.com", relationship: "personal" }, COHORTS),
    /Only the founder/,
  )
  assert.equal(store.writes, 0)
})

test("staff: merging involves a private Person only for the founder, and never personal into business", async () => {
  const store = new MemoryStore()
  const a = await personalPerson(store, "a@example.com")
  const { person: b } = await ensurePerson(store, { contact: { name: "B", email: "b@example.com" }, source: "manual", at: AT })
  await assert.rejects(mergePeople(store, b.id, a.id, "admin@example.com", false), (e: unknown) => e instanceof CoreRuleError && e.status === 404)
  await assert.rejects(mergePeople(store, b.id, a.id, "founder@example.com", true), /make the personal one business first/)
})

// ── 3. Never outbound ───────────────────────────────────────────────────────────────────────────────────────────

test("outbound: a personal contact is never emailable by a sequence or broadcast, whatever its consent", () => {
  const consent = consentFromSource("web", AT)
  assert.equal(canEmail({ consent, relationship: "personal" }, false).allowed, false)
  assert.equal(canEmail({ consent, relationship: "business" }, false).allowed, true)
})

test("outbound: promoting a personal contact makes it business before the lead path, so the lead path never sees personal", async () => {
  const store = new MemoryStore()
  const friend = await personalPerson(store, "friend@example.com")
  const leads = new FakeLeadPath()
  const activity: Activity = {
    id: "n1",
    type: "note",
    source: "manual",
    occurred_at: AT,
    contact: { email: "friend@example.com" },
    person_id: friend.id,
    summary: "Talked about a shoot",
    visibility: "private",
    triaged: false,
    created_at: AT,
  }
  await assert.rejects(triageActivity(store, leads, { activity, decision: "promote", actor: "admin@example.com" }, COHORTS))
  assert.equal(leads.calls.length, 0)
  const r = await triageActivity(store, leads, { activity, decision: "promote", actor: "founder@example.com", founder: true }, COHORTS)
  assert.equal(leads.calls.length, 1)
  assert.equal(leads.calls[0].person.relationship, "business")
  assert.equal(r.person?.visibility, "business")
  assert.equal(store.people.get(friend.id)?.lifecycle_stage, "lead")
  // And the Firestore lead path refuses a personal Person on its own.
  assert.match(read("lib/core-model/firestore-store.ts"), /if \(person\.relationship === "personal"\) return \{ leadId: null \}/)
})

test("outbound: no outbound surface reads the core model's people (sequences and broadcasts read leads and audiences)", () => {
  for (const f of [
    "lib/outreach-sequence.ts",
    "lib/broadcast-send.ts",
    "lib/broadcast-ledger.ts",
    "app/api/cron/outreach-sequence/route.ts",
    "app/api/cron/mailchimp-push/route.ts",
  ]) {
    // Recording what was sent (lib/core-model/messages*, message-paths: write-only, V1 item 4 "The CRM keeps the full
    // text") is allowed; any other use of the core model, or any read of people, is not.
    const src = read(f).replace(/["']@?\/?(?:\.\.?\/|lib\/)*core-model\/(?:messages|messages-server|message-paths)["']/g, "")
    assert.doesNotMatch(src, /core-model|firestore-people|crm_people/, f)
  }
  for (const f of ["lib/core-model/messages.ts", "lib/core-model/messages-server.ts", "lib/core-model/message-paths.ts"]) {
    assert.doesNotMatch(read(f), /firestore-people|crm_people|listPeople|getCoreView/, `${f} reads no people`)
  }
})

test("personal: a lead or client is business; a personal contact cannot be added at, or moved to, a later stage", async () => {
  const store = new MemoryStore()
  await assert.rejects(
    ensurePerson(store, { contact: { name: "X", email: "x@example.com" }, source: "manual", at: AT, relationship: "personal", allowPrivate: true, stage: "lead" }),
    /business contact/,
  )
  const friend = await personalPerson(store)
  await assert.rejects(editPerson(store, friend.id, { lifecycle_stage: "lead" }, { founder: true, byPerson: true }), /business first/)
  // Only the founder changes the relationship.
  const { person: biz } = await ensurePerson(store, { contact: { name: "B", email: "b@example.com" }, source: "manual", at: AT })
  await assert.rejects(editPerson(store, biz.id, { relationship: "personal" }, { founder: false, byPerson: true }), /Only the founder/)
  const made = await editPerson(store, friend.id, { relationship: "business" }, { founder: true, byPerson: true })
  assert.equal(made.visibility, "business")
})

// ── 4. Clients never revert ─────────────────────────────────────────────────────────────────────────────────────

test("clients never revert: no move back from customer, through the rule, the service, the store and the route", async () => {
  assert.match(stageMoveRefusal("customer", "lead") ?? "", /never reverts/)
  assert.match(stageMoveRefusal("customer", "contact") ?? "", /never reverts/)
  assert.equal(stageMoveRefusal("lead", "customer"), null)
  assert.equal(stageMoveRefusal("lead", "contact"), null)
  assert.equal(stageMoveRefusal("customer", "customer"), null)

  const store = new MemoryStore()
  const { person } = await ensurePerson(store, { contact: { name: "C", email: "c@example.com" }, source: "manual", at: AT, stage: "customer" })
  await assert.rejects(editPerson(store, person.id, { lifecycle_stage: "lead" }, { founder: true, byPerson: true }), (e: unknown) => e instanceof CoreRuleError && e.status === 409)
  await assert.rejects(store.updatePerson(person.id, { lifecycle_stage: "contact" }), /never reverts/)
  // A later arrival at an earlier stage leaves the customer a customer.
  await ensurePerson(store, { contact: { email: "c@example.com" }, source: "web", at: AT, stage: "contact" })
  assert.equal(store.people.get(person.id)?.lifecycle_stage, "customer")

  // The route edits through the one edit service, which refuses the move before anything is written.
  assert.match(read("app/api/admin/core/people/[id]/route.ts"), /editPersonRecord\(/)
  assert.match(read("lib/core-model/edit.ts"), /stageMoveRefusal\(current\.lifecycle_stage, edit\.lifecycle_stage\)/)
  assert.match(read("lib/firestore-people.ts"), /stageMoveRefusal\(cur\.data\(\)\?\.lifecycle_stage, patch\.lifecycle_stage\)/)
})

// ── 5. Automation never edits the address book ──────────────────────────────────────────────────────────────────

test("automation: never edits a Person's address-book fields; enrichment writes the Organization only", async () => {
  assert.match(automationPatchRefusal({ name: "X" }) ?? "", /never edits address-book fields/)
  assert.match(automationPatchRefusal({ phones: [] }) ?? "", /phones/)
  assert.equal(automationPatchRefusal({ lifecycle_stage: "lead", roles: [] }), null)
  const store = new MemoryStore()
  const { person } = await ensurePerson(store, { contact: { name: "A", email: "a@example.com" }, source: "manual", at: AT })
  await assert.rejects(editPerson(store, person.id, { title: "CEO" }, { founder: true, byPerson: false }), /Automation never edits/)
  // The company lookup (Apollo) reaches no Person write.
  const enrichers = walk(join(ROOT, "lib")).filter((f) => /enrichByEmail/.test(readFileSync(f, "utf-8")) && !f.includes("__tests__"))
  for (const f of enrichers) assert.doesNotMatch(readFileSync(f, "utf-8"), /updatePerson\(/, f)
})

test("automation: a matched arrival never changes the Person's name, phones or title", async () => {
  const store = new MemoryStore()
  const { person } = await ensurePerson(store, { contact: { name: "Ana Reyes", email: "ana@example.com", phone: "210-555-0100", title: "Producer" }, source: "manual", at: AT })
  await ensurePerson(store, { contact: { name: "A. R.", email: "ana@example.com", phone: "210-555-0111", title: "Intern" }, source: "web", at: AT })
  const after = store.people.get(person.id) as Person
  assert.equal(after.name, "Ana Reyes")
  assert.deepEqual(after.phones, ["210-555-0100"])
  assert.equal(after.title, "Producer")
})

// ── 6. Latest edit wins ─────────────────────────────────────────────────────────────────────────────────────────

const book = (over: Partial<AddressBook> = {}): AddressBook => ({ ...emptyAddressBook(), name: { given: "Pat", family: "Friend" }, ...over })

test("latest edit wins: a field changed on one side only takes that side", () => {
  const snapshot = book({ phones: [{ value: "210-555-0100", type: "mobile" }] })
  const crm = book({ phones: [{ value: "210-555-0100", type: "mobile" }], organizations: [{ title: "Producer" }] })
  const google = book({ phones: [{ value: "210-555-0177", type: "mobile" }] })
  const r = mergeLatestEditWins({ crm, snapshot, google, crmEditedAt: "2026-11-13T10:00:00Z", googleUpdatedAt: "2026-11-13T09:00:00Z" })
  assert.deepEqual(r.book.phones, google.phones, "Google changed phones and the CRM did not: Google's value")
  assert.deepEqual(r.book.organizations, [{ title: "Producer" }], "the CRM changed the title and Google did not: the CRM's value")
  assert.deepEqual(r.changes.map((c) => [c.field, c.winner]), [["phones", "google"]])
})

test("latest edit wins: both changed, the later edit wins and the overwritten value is kept", () => {
  const snapshot = book({ organizations: [{ title: "Intern" }] })
  const crm = book({ organizations: [{ title: "Producer" }] })
  const google = book({ organizations: [{ title: "Director" }] })
  const googleLater = mergeLatestEditWins({ crm, snapshot, google, crmEditedAt: "2026-11-13T10:00:00Z", googleUpdatedAt: "2026-11-13T11:00:00Z" })
  assert.deepEqual(googleLater.book.organizations, google.organizations)
  assert.deepEqual(googleLater.changes, [{ field: "organizations", before: crm.organizations, after: google.organizations, winner: "google" }])

  const crmLater = mergeLatestEditWins({ crm, snapshot, google, crmEditedAt: "2026-11-13T12:00:00Z", googleUpdatedAt: "2026-11-13T11:00:00Z" })
  assert.deepEqual(crmLater.book.organizations, crm.organizations)
  assert.deepEqual(crmLater.changes, [{ field: "organizations", before: google.organizations, after: crm.organizations, winner: "crm" }])
})

test("latest edit wins: labels are Google's alone; equal edits on both sides are not a conflict", () => {
  const snapshot = book()
  const crm = book({ phones: [{ value: "210-555-0100" }], labels: ["Old"] })
  const google = book({ phones: [{ value: "210-555-0100" }], labels: ["Business"] })
  const r = mergeLatestEditWins({ crm, snapshot, google })
  assert.deepEqual(r.book.labels, ["Business"])
  assert.deepEqual(r.changes, [])
})

test("address book: a person's CRM edit updates the book (keeping a kept phone's type), and the book gives the Person's fields", () => {
  const b = book({ phones: [{ value: "210-555-0100", type: "mobile" }], organizations: [{ name: "Alamo Labs", title: "Producer" }] })
  const next = applyPersonEditToBook(b, { name: "Patricia Friend", phones: ["210-555-0100", "210-555-0101"], title: "Director" })
  assert.deepEqual(next.name, { given: "Patricia", family: "Friend" })
  assert.deepEqual(next.phones, [{ value: "210-555-0100", type: "mobile" }, { value: "210-555-0101", type: undefined }])
  assert.equal(next.organizations[0].title, "Director")
  assert.equal(next.organizations[0].name, "Alamo Labs")
  const f = personFieldsFromBook(next)
  assert.equal(f.name, "Patricia Friend")
  assert.equal(f.title, "Director")
})

test("address book: an edit through editPerson stamps the edit time used by latest edit wins", async () => {
  const store = new MemoryStore()
  const friend = await personalPerson(store)
  // The phone holds no copy of the CRM's notes, so a note is not an edit the phone could lose to.
  const noted = await editPerson(store, friend.id, { notes: "x" }, { founder: true, byPerson: true })
  assert.equal(noted.address_book_edited_at, undefined)
  const edited = await editPerson(store, friend.id, { title: "Producer" }, { founder: true, byPerson: true })
  assert.ok(edited.address_book_edited_at)
  const stageOnly = await editPerson(store, friend.id, { roles: [] }, { founder: true, byPerson: true })
  assert.equal(stageOnly.address_book_edited_at, edited.address_book_edited_at)
})

// ── Dismissed is never stored (with the pending-arrival hook) ───────────────────────────────────────────────────

test("google contacts: dismissing a phone arrival forgets it and writes nothing to the store", async () => {
  const store = new MemoryStore()
  const discarded: string[] = []
  const pending: PendingArrivals = {
    async discard(id) {
      discarded.push(id)
    },
    async link(p) {
      return p
    },
  }
  const arrival: Activity = {
    id: "gc:9",
    type: "google_contact",
    source: "google_contacts",
    occurred_at: AT,
    contact: { name: "New Friend" },
    summary: "Added on the phone",
    relationship: "personal",
    visibility: "private",
    read_only: true,
    triaged: false,
    created_at: AT,
  }
  const r = await triageActivity(store, new FakeLeadPath(), { activity: arrival, decision: "dismiss", actor: "f@example.com", founder: true }, COHORTS, pending)
  assert.equal(r.stored, false)
  assert.equal(store.writes, 0)
  assert.deepEqual(discarded, ["gc:9"])
})

test("google contacts: saving a phone arrival as personal stores a private Person, out of the inbox, and links it", async () => {
  const store = new MemoryStore()
  const linked: string[] = []
  const pending: PendingArrivals = {
    async discard() {},
    async link(p) {
      linked.push(p.id)
      return p
    },
  }
  const arrival: Activity = {
    id: "gc:10",
    type: "google_contact",
    source: "google_contacts",
    occurred_at: AT,
    contact: { name: "New Friend", phone: "210-555-0123" },
    summary: "Added on the phone",
    relationship: "personal",
    visibility: "private",
    address_book: book({ name: { given: "New", family: "Friend" }, phones: [{ value: "210-555-0123", type: "mobile" }] }),
    read_only: true,
    triaged: false,
    created_at: AT,
  }
  const r = await triageActivity(store, new FakeLeadPath(), { activity: arrival, decision: "save", actor: "f@example.com", founder: true }, COHORTS, pending)
  assert.equal(r.person?.relationship, "personal")
  assert.equal(r.person?.visibility, "private")
  assert.deepEqual(r.person?.address_book?.phones, [{ value: "210-555-0123", type: "mobile" }])
  assert.deepEqual(linked, [r.person?.id])
  const stored = [...store.activities.values()][0]
  assert.equal(store.triage.has(stored.id), true, "the stored activity is triaged, so it leaves the inbox")
  assert.equal(stored.visibility, "private")
})

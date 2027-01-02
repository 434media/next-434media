/**
 * Offline. The Cleanup's add runs (TSK-117; lib/core-model/cleanup-add.ts and cleanup-add-server.ts): the rules on invented
 * records, then the real plan, add and undo on an in-memory Firestore. Every name and address here is made up.
 *   1. who is new, restored, already there or left out, first rule first; a person's own choice always stands;
 *   2. what a new person holds, and where their company comes from; nothing waits in the inbox or goes anywhere else;
 *   3. Undo deletes nothing: what was added goes to the Lookup, what was restored goes back under the mark it had;
 *   4. an add and an undo stopped at every single write in turn, by a refused write and by the server stopping, then run
 *      again, end the same: no second person, company, link, note or history entry;
 *   5. what someone added, removed, edited, moved or used in the meantime is left alone and counted;
 *   6. a move plan and an add plan live side by side, and neither runs the other's;
 *   7. a restore stopped between its writes never leaves a link ended; the recount never answers from old lists;
 *   8. only the founder can plan, add or undo.
 *
 * Run: tsx --test lib/__tests__/core-model-cleanup-add.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { sep } from "node:path"
import type { Affiliation, LookupMark, Organization, Person } from "../../types/core-model"
import type { User } from "../session-cookie"
import { addLine, classifyAdd, type AddItem, type AddRequest } from "../core-model/cleanup-add"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"

const load = createRequire(__filename)
const memory = installMemoryFirestore(load)
const stub = load.resolve("../firebase-admin")

// The stores log each read; a rehearsal runs thousands.
console.log = () => {}
console.warn = () => {}
console.error = () => {}

/** The modules as a new server instance holds them: no cache survives from the last one. */
function instance() {
  for (const id of Object.keys(load.cache)) {
    if (id !== stub && !id.includes(`${sep}node_modules${sep}`) && !id.includes(`${sep}__tests__${sep}`)) delete load.cache[id]
  }
  return {
    ...(load("../core-model/cleanup-server") as typeof import("../core-model/cleanup-server")),
    ...(load("../core-model/cleanup-add-server") as typeof import("../core-model/cleanup-add-server")),
    ...(load("../core-model/read") as typeof import("../core-model/read")),
    ...(load("../core-model/lookup-move") as typeof import("../core-model/lookup-move")),
    ...(load("../core-model/service") as typeof import("../core-model/service")),
    editPersonRecord: (load("../core-model/edit") as typeof import("../core-model/edit")).editPersonRecord,
    store: (load("../core-model/firestore-store") as typeof import("../core-model/firestore-store")).firestoreCoreStore,
  }
}

const AT = "2026-01-10T15:00:00.000Z"
const ACTOR = "founder@example.test"
const VIEWER = { email: ACTOR, founder: true, superAdmin: true, role: "full_admin" } as unknown as import("../core-model/read").Viewer
const tick = () => new Promise((r) => setTimeout(r, 5))

const mark = (over: Partial<LookupMark> = {}): LookupMark => ({ at: AT, by: ACTOR, reason: "not-tied", via: "cleanup", run_id: "earlier-move", before: { ended_links: [] }, ...over })

// ── 1. The rules ─────────────────────────────────────────────────────────────────────────────────────────────

const person = (id: string, name: string, emails: string[], extra: Partial<Person> = {}): Person =>
  ({
    id,
    name,
    emails,
    phones: [],
    lifecycle_stage: "contact",
    roles: [],
    consent: { email: { status: "none", basis: "none", source: "manual", at: "" } },
    source: "manual",
    visibility: "business",
    relationship: "business",
    legacy_refs: [],
    created_at: AT,
    updated_at: AT,
    ...extra,
  }) as Person
const org = (id: string, name: string, domain: string, extra: Partial<Organization> = {}): Organization => ({ id, name, domain, roles: [], visibility: "business", legacy_refs: [], created_at: AT, updated_at: AT, ...extra })
const link = (id: string, person_id: string, organization_id: string): Affiliation => ({ id, person_id, organization_id, role: "works_at", active: true, created_at: AT, updated_at: AT })
const asked = (email: string, name?: string, sources: string[] = []) => ({ email, name, sources })
const plan = (view: { people?: Person[]; organizations?: Organization[]; affiliations?: Affiliation[] }, request: Partial<AddRequest>, claimed?: Map<string, Person>) =>
  classifyAdd({ people: [], organizations: [], affiliations: [], ...view }, { people: [], restore_ids: [], ...request }, claimed)

test("the rules: one request against each record it can meet", () => {
  const out = { archived: mark() }
  const people = [
    person("here", "Nia Sample", ["nia@crm-example.test"]),
    person("old", "Ona Sample", ["ona@southbay-example.test"], { read_only: true }),
    person("gone", "Omar Placeholder", ["omar@harbor-example.test"], out),
    person("removed", "Rae Placeholder", ["rae@harbor-example.test"], { archived: mark({ reason: "removed", via: "admin" }) }),
    person("marked", "Max Placeholder", ["max@harbor-example.test"], { archived: mark({ reason: "marked", via: "admin" }) }),
    person("ours", "Olive Placeholder", ["olive@434media.com"], out),
    person("merged", "Mia Merged", ["mia@merged-example.test"], { merged_into: "here" }),
  ]
  const cases: [string, Partial<AddRequest>, "new" | "restore" | "already" | string][] = [
    ["someone in the CRM holds it, in any case", { people: [asked(" NIA@CRM-example.test ")] }, "already"],
    ["an old list holds it", { people: [asked("ona@southbay-example.test")] }, "already"],
    ["someone in the Lookup holds it", { people: [asked("omar@harbor-example.test", "Another Name")] }, "restore"],
    ["they were removed by a person", { people: [asked("rae@harbor-example.test")] }, "persons_choice"],
    ["they were marked by a person", { people: [asked("max@harbor-example.test")] }, "persons_choice"],
    ["nobody holds it, but the name is in the CRM", { people: [asked("nia@elsewhere-example.test", "Sample, Nia")] }, "possible_match"],
    ["nobody holds it, but the name is on an old list", { people: [asked("o@elsewhere-example.test", "Ona Sample")] }, "possible_match"],
    ["the same name only in the Lookup is no match", { people: [asked("o2@elsewhere-example.test", "Omar Placeholder")] }, "new"],
    ["a first name alone is no match", { people: [asked("nia2@elsewhere-example.test", "Nia")] }, "new"],
    ["nobody holds it", { people: [asked("ada@newfirm-example.test", "Ada Newcomer")] }, "new"],
    ["no name", { people: [asked("info@newfirm-example.test")] }, "new"],
    ["434's own address", { people: [asked("ada@434media.com")] }, "own_address"],
    ["434's own address, in the Lookup", { people: [asked("olive@434media.com")] }, "own_address"],
    ["no address", { people: [asked("", "Ada Newcomer")] }, "invalid_address"],
    ["not an address", { people: [asked("ada at example", "Ada Newcomer")] }, "invalid_address"],
    ["restored by id", { restore_ids: ["gone"] }, "restore"],
    ["by id, removed by a person", { restore_ids: ["removed"] }, "persons_choice"],
    ["by id, marked by a person", { restore_ids: ["marked"] }, "persons_choice"],
    ["by id, 434's own", { restore_ids: ["ours"] }, "own_address"],
    ["by id, in the CRM", { restore_ids: ["here"] }, "already"],
    ["by id, nobody", { restore_ids: ["no-such-person"] }, "not_found"],
    ["by id, merged away", { restore_ids: ["merged"] }, "not_found"],
  ]
  for (const [note, request, want] of cases) {
    const { items, counts, left_out } = plan({ people }, request)
    const got = left_out[0]?.why ?? (counts.people.new ? "new" : counts.people.restore ? "restore" : "already")
    assert.equal(got, want, note)
    assert.equal(items.length, want === "new" || want === "restore" ? 1 : 0, note)
    assert.equal(counts.people.new + counts.people.restore + counts.people.already + left_out.length, 1, `${note}: counted once`)
    if (want === "restore") assert.deepEqual(items, [{ action: "restore", id: "gone" }], note)
  }
})

test("the rules: a request made twice counts once, and a plan never makes two people of one name", () => {
  const people = [person("gone", "Omar Placeholder", ["omar@harbor-example.test"], { archived: mark() })]
  const { items, counts, left_out } = plan(
    { people },
    {
      people: [
        asked("ada@newfirm-example.test", undefined, ["inbox"]),
        asked("ADA@newfirm-example.test", "Ada Newcomer", ["inbox", "QuickBooks"]),
        asked("ada@second-example.test", "Ada Newcomer"),
        asked("omar@harbor-example.test"),
        asked("omar@second-example.test", "Omar Placeholder"),
      ],
      restore_ids: ["gone", "gone"],
    },
  )
  assert.deepEqual(items, [
    { action: "restore", id: "gone" },
    { action: "add", email: "ada@newfirm-example.test", name: "Ada Newcomer", sources: ["inbox", "QuickBooks"], company: "newfirm-example.test" },
  ] satisfies AddItem[])
  assert.deepEqual(counts.people, { new: 1, restore: 1, already: 0 })
  assert.deepEqual(left_out, [{ why: "possible_match", row: 2 }, { why: "possible_match", row: 4 }])
})

test("the rules: an address taken off a record is still its person's", () => {
  const gone = person("gone", "Omar Placeholder", [], { archived: mark() })
  const { items } = plan({ people: [gone] }, { people: [asked("omar@old-example.test")] }, new Map([["omar@old-example.test", gone]]))
  assert.deepEqual(items, [{ action: "restore", id: "gone" }])
})

test("the rules: a company comes from a business domain, and a restored person's only if they are linked to it", () => {
  const organizations = [
    org("there", "Crm Example", "crm-example.test"),
    org("gonefirm", "Harbor Example", "harbor-example.test", { archived: mark() }),
    org("removedfirm", "Removed Example", "removed-example.test", { archived: mark({ reason: "removed", via: "admin" }) }),
  ]
  const people = [
    person("gone", "Omar Placeholder", ["omar@harbor-example.test"], { archived: mark() }),
    person("unlinked", "Uma Placeholder", ["uma@harbor-example.test"], { archived: mark() }),
  ]
  const free = ["gmail.com", "icloud.com"].map((d) => asked(`someone@${d}`))
  const { items, counts } = plan(
    { people, organizations, affiliations: [link("l1", "gone", "gonefirm")] },
    { people: [asked("a@newfirm-example.test"), asked("b@newfirm-example.test"), asked("c@crm-example.test"), asked("d@removed-example.test"), ...free], restore_ids: ["gone", "unlinked"] },
  )
  assert.deepEqual(items.map((i) => [i.action, i.company]), [
    ["restore", "harbor-example.test"],
    ["restore", undefined],
    ["add", "newfirm-example.test"],
    ["add", "newfirm-example.test"],
    ["add", "crm-example.test"],
    ["add", "removed-example.test"],
    ["add", undefined],
    ["add", undefined],
  ])
  assert.deepEqual(counts.companies, { new: 1, restore: 1, already: 1, persons_choice: 1 })
})

test("the counts line says who is left out and why, in plain words", () => {
  const { counts } = plan({ people: [person("here", "Nia Sample", ["nia@crm-example.test"])] }, { people: [asked("ada@newfirm-example.test"), asked("nia@crm-example.test"), asked("n@x-example.test", "Nia Sample"), asked("nope")] })
  assert.equal(
    addLine(counts),
    "People: 1 new, 0 restored from the Removed list, 1 already in the CRM, 2 left out (1 possible match: the same full name as someone in the CRM; 1 unusable address). Their companies: 1 new, 0 restored from the Removed list, 0 already there.",
  )
})

// ── The rehearsal ────────────────────────────────────────────────────────────────────────────────────────────

const util = load("../core-model/firestore-util") as typeof import("../core-model/firestore-util")

/** Someone and their company in the CRM, one of each in the Lookup, two people taken out by hand, and one old row. */
function seed(): MemoryFirestore {
  const db = memory.reset()
  const put = (collection: string, { id, ...data }: { id: string; [field: string]: unknown }) => db.docs.set(`${collection}/${id}`, structuredClone(data))
  const ended = { id: "l-omar", person_id: "gone", organization_id: "gonefirm", role: "works_at" as const }
  for (const p of [
    person("here", "Nia Sample", ["nia@crm-example.test"]),
    person("stays", "Sol Sample", ["sol@stays-example.test"]),
    person("gone", "Omar Placeholder", ["omar@harbor-example.test"], { archived: mark({ before: { ended_links: [ended] } }), title: "Buyer" }),
    person("quiet", "Quin Placeholder", [], { archived: mark() }),
    person("removed", "Rae Placeholder", ["rae@harbor-example.test"], { archived: mark({ reason: "removed", via: "admin", run_id: undefined }) }),
  ]) {
    put("crm_people", JSON.parse(JSON.stringify(p)))
    for (const email of p.emails) put("crm_person_emails", { id: util.emailClaimId(email), email, person_id: p.id, at: AT })
  }
  for (const o of [org("firm", "Crm Example", "crm-example.test"), org("gonefirm", "Harbor Example", "harbor-example.test", { archived: mark({ before: { ended_links: [{ ...ended, id: "l-sol", person_id: "stays" }] } }) })]) {
    put("crm_organizations", JSON.parse(JSON.stringify(o)))
    put("crm_org_domains", { id: util.domainClaimId(o.domain!), domain: o.domain, organization_id: o.id, at: AT })
  }
  put("crm_affiliations", { ...link("l-nia", "here", "firm") })
  put("crm_affiliations", { ...link("l-omar", "gone", "gonefirm"), active: false })
  put("crm_affiliations", { ...link("l-sol", "stays", "gonefirm"), active: false })
  put("crm_clients", { id: "c1", status: "prospect", company_name: "Southbay Example", name: "Ona Sample", email: "ona@southbay-example.test", created_at: AT, updated_at: AT })
  return db
}

const REQUEST: AddRequest = {
  people: [
    asked("ada@newfirm-example.test", "Ada Newcomer", ["inbox", "QuickBooks"]),
    asked("bo@newfirm-example.test", "Bo Newcomer", ["inbox"]),
    asked("cy@crm-example.test", "Cy Newcomer"),
    asked("di@harbor-example.test", "Di Newcomer", ["inbox"]),
    asked("ed@southbay-example.test", "Ed Newcomer", ["inbox"]),
    asked(`fay.newcomer@${"icloud.com"}`, "Fay Newcomer", ["inbox"]),
    asked("omar@harbor-example.test"),
    asked("nia@crm-example.test"),
    asked("ona@southbay-example.test"),
    asked("rae@harbor-example.test"),
    asked("n@elsewhere-example.test", "Nia Sample"),
  ],
  restore_ids: ["quiet"],
}
const ADDED = ["Ada Newcomer", "Bo Newcomer", "Cy Newcomer", "Di Newcomer", "Ed Newcomer", "Fay Newcomer"]

async function planned(db = seed()) {
  const run = await instance().planAdd({ actor: ACTOR, ...REQUEST })
  return { db, run }
}
async function added() {
  const p = await planned()
  await instance().addCleanupBatch(p.run.id, ACTOR, VIEWER)
  await tick()
  return p
}

const runOf = (db: MemoryFirestore, id: string) => db.all("crm_cleanup_runs").get(id)!
const byName = (db: MemoryFirestore, name: string) => {
  const hits = [...db.all("crm_people")].filter(([, p]) => p.name === name)
  assert.equal(hits.length, 1, `one ${name}`)
  return { id: hits[0][0], ...hits[0][1] } as Person
}
const byDomain = (db: MemoryFirestore, domain: string) => {
  const hits = [...db.all("crm_organizations")].filter(([, o]) => o.domain === domain)
  assert.equal(hits.length, 1, `one ${domain}`)
  return { id: hits[0][0], ...hits[0][1] } as Organization
}
const names = (xs: { name: string }[]) => xs.map((x) => x.name).sort()

/** Everything stored, with ids as names and without times: two databases that say the same are the same. */
function stateOf(db: MemoryFirestore, runId: string): string {
  const label = new Map<string, string>([[runId, "RUN"]])
  for (const [id, p] of db.all("crm_people")) label.set(id, `person:${String(p.name)}`)
  for (const [id, o] of db.all("crm_organizations")) label.set(id, `company:${String(o.domain)}`)
  const say = (v: unknown): unknown => {
    if (typeof v === "string") {
      let s = v
      for (const [id, name] of label) s = s.split(id).join(name)
      return /^\d{4}-\d\d-\d\dT/.test(s) && s !== AT ? "then" : s
    }
    if (Array.isArray(v)) return v.map(say)
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, say(x)]))
    return v
  }
  const rows: string[] = []
  for (const [path, doc] of db.docs) {
    // How many tries it took is the one thing allowed to differ.
    if (path === `crm_cleanup_runs/${runId}`) rows.push(JSON.stringify(["run", say({ ...doc, batches: null, lease_until: "" })]))
    // A link's own id is random; everything else is found by an id that means something.
    else if (path.startsWith("crm_affiliations/")) rows.push(JSON.stringify(["link", say(doc)]))
    else rows.push(JSON.stringify([say(path), say(doc)]))
  }
  return rows.sort().join("\n")
}

test("a plan writes no contact, and its counts are what the run then does", async () => {
  const db = seed()
  const before = new Map(db.docs)
  const run = await instance().planAdd({ actor: ACTOR, ...REQUEST })
  const touched = [...db.docs.keys()].filter((k) => db.docs.get(k) !== before.get(k))
  assert.ok(touched.every((k) => k.startsWith("crm_cleanup_runs/")), touched.join(", "))
  assert.deepEqual([run.kind, run.status, run.total], ["add", "proposed", 8])
  assert.deepEqual(run.counts.people, { new: 6, restore: 2, already: 2 })
  assert.deepEqual(run.counts.companies, { new: 1, restore: 1, already: 2, persons_choice: 0 })
  assert.deepEqual(run.counts.crm_before, { people: 3, organizations: 2 })
  assert.deepEqual(run.left_out, [{ why: "persons_choice", row: 9 }, { why: "possible_match", row: 10 }])
  assert.ok(!("left_out" in runOf(db, run.id)), "the list left out is answered, not kept")
})

test("the add: what a new person holds, where their company comes from, and who comes back", async () => {
  const { db, run } = await planned()
  const collections = new Set([...db.docs.keys()].map((k) => k.split("/")[0]))
  const p = await instance().addCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([p.done, p.skipped, p.finished, p.run.status, p.run.moved, p.run.companies], [8, 0, true, "done", 8, 2])

  const ada = byName(db, "Ada Newcomer")
  assert.deepEqual(
    [ada.emails, ada.source, ada.relationship, ada.visibility, ada.lifecycle_stage, ada.roles, ada.added_by, ada.saved_by_run, ada.archived, ada.google],
    [["ada@newfirm-example.test"], "manual", "business", "business", "contact", [], ACTOR, run.id, undefined, undefined],
  )
  assert.equal(ada.consent.email.status, "none")
  for (const name of ADDED) assert.ok(!byName(db, name).archived, name)

  const links = [...db.all("crm_affiliations").values()] as unknown as Affiliation[]
  const companiesOf = (name: string) => links.filter((l) => l.person_id === byName(db, name).id && l.active).map((l) => [l.organization_id, l.role])
  const newfirm = byDomain(db, "newfirm-example.test")
  assert.equal(newfirm.saved_by_run, run.id)
  assert.deepEqual(companiesOf("Ada Newcomer"), [[newfirm.id, "works_at"]])
  assert.deepEqual(companiesOf("Bo Newcomer"), [[newfirm.id, "works_at"]], "one company for the two of them")
  assert.deepEqual(companiesOf("Cy Newcomer"), [["firm", "works_at"]])
  assert.deepEqual(companiesOf("Di Newcomer"), [["gonefirm", "works_at"]], "restored, not made again")
  assert.deepEqual(companiesOf("Fay Newcomer"), [], "free mail makes none")
  assert.equal(db.all("crm_organizations").size, 3)

  const omar = byName(db, "Omar Placeholder")
  assert.deepEqual([omar.id, omar.title, omar.archived ?? null, companiesOf("Omar Placeholder")], ["gone", "Buyer", null, [["gonefirm", "works_at"]]], "their own record, link and fields")
  assert.ok(!byName(db, "Quin Placeholder").archived)
  assert.equal(byName(db, "Rae Placeholder").archived?.reason, "removed", "a person's choice stands")

  const notes = [...db.all("crm_activities").values()].filter((a) => a.type === "note")
  assert.deepEqual(notes.map((a) => a.summary).sort(), [
    "Added in the CRM rebuild",
    ...Array(4).fill("Added in the CRM rebuild from: inbox"),
    "Added in the CRM rebuild from: inbox, QuickBooks",
  ])
  const s = instance()
  const view = await s.rebuildVisibleCoreView(VIEWER)
  assert.deepEqual(s.inboxItems(view), [], "nothing waits in the inbox")
  assert.deepEqual(names(view.people), [...ADDED, "Nia Sample", "Omar Placeholder", "Ona Sample", "Quin Placeholder", "Sol Sample"].sort())
  assert.deepEqual(names(view.organizations), ["Crm Example", "Harbor Example", "Southbay Example", "newfirm-example.test"].sort())
  const ed = view.people.find((x) => x.name === "Ed Newcomer")!
  const southbay = view.organizations.find((o) => o.name === "Southbay Example")!
  assert.ok(view.affiliations.some((l) => l.person_id === ed.id && l.organization_id === southbay.id), "linked to the old list's company")

  const totals = await s.recountCleanup(VIEWER)
  assert.deepEqual(
    [totals.crm_people + totals.crm_old_people, totals.crm_organizations + totals.crm_old_organizations],
    [p.run.counts.crm_before.people + p.run.moved, p.run.counts.crm_before.organizations + p.run.companies!],
    "the recount finds what the screen expects",
  )
  const more = [...new Set([...db.docs.keys()].map((k) => k.split("/")[0]))].filter((c) => !collections.has(c))
  assert.deepEqual(more.sort(), ["crm_activities", "crm_activity_triage"], "nothing else is written: no lead, suppression, audience or sync record")
})

test("undo: nothing is deleted, the added go to the Lookup, and the restored go back as they were", async () => {
  const start = seed()
  const { db, run } = await planned(start)
  const was = new Map(["crm_people/gone", "crm_people/quiet", "crm_organizations/gonefirm"].map((k) => [k, db.docs.get(k)!.archived]))
  await instance().addCleanupBatch(run.id, ACTOR, VIEWER)
  const held = [...db.docs.keys()]
  const p = await instance().undoAddBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([p.done, p.skipped, p.finished, p.run.status, p.run.restored, p.run.undo_skipped], [10, 0, true, "undone", 10, 0])
  assert.ok(held.every((k) => db.docs.has(k)), "nothing is deleted")
  for (const name of ADDED) assert.deepEqual([byName(db, name).archived?.reason, byName(db, name).archived?.run_id], ["not-tied", run.id], name)
  for (const [path, archived] of was) assert.deepEqual(db.docs.get(path)!.archived, archived, `${path}: the mark it had`)
  assert.equal(db.docs.get("crm_affiliations/l-omar")!.active, false)
  assert.equal(db.docs.get("crm_affiliations/l-sol")!.active, false)
  const s = instance()
  const view = await s.rebuildVisibleCoreView(VIEWER)
  assert.deepEqual([names(view.people), names(view.organizations)], [["Nia Sample", "Ona Sample", "Sol Sample"], ["Crm Example", "Southbay Example"]], "the CRM as it was")
  assert.deepEqual(s.inboxItems(view), [])
  await assert.rejects(instance().addCleanupBatch(run.id, ACTOR, VIEWER), /This run is undone/)

  // The same list again finds the people it undid, and brings them back rather than making them twice.
  const again = await instance().planAdd({ actor: ACTOR, ...REQUEST })
  assert.deepEqual([again.counts.people, again.counts.companies.new], [{ new: 0, restore: 8, already: 2 }, 0])
  await instance().addCleanupBatch(again.id, ACTOR, VIEWER)
  const back = await instance().rebuildVisibleCoreView(VIEWER)
  assert.equal(back.people.length, 11)
  const ada = byName(db, "Ada Newcomer")
  assert.ok(back.affiliations.some((l) => l.person_id === ada.id && l.organization_id === byDomain(db, "newfirm-example.test").id), "with their company")
})

test("a small batch size: the add and the undo each carry on where they were", async () => {
  const { db, run } = await planned()
  const whole = await planned()
  await instance().addCleanupBatch(whole.run.id, ACTOR, VIEWER)
  const one = stateOf(whole.db, whole.run.id)
  memory.reset(db)
  const small = memory.reset(db)
  for (let i = 0; i < 4; i++) await instance().addCleanupBatch(run.id, ACTOR, VIEWER, 2)
  assert.equal(runOf(small, run.id).status, "done")
  assert.equal(stateOf(small, run.id), one)
  let undone = 0
  for (let i = 0; i < 9 && runOf(small, run.id).status !== "undone"; i++) undone += (await instance().undoAddBatch(run.id, ACTOR, VIEWER, 3)).done
  assert.deepEqual([undone, runOf(small, run.id).restored, runOf(small, run.id).status], [10, 10, "undone"])
})

// ── 4. A stop at every write ─────────────────────────────────────────────────────────────────────────────────

/** The lease ends five minutes after a batch that never came back. */
const leaseEnds = (db: MemoryFirestore, runId: string) => {
  const path = `crm_cleanup_runs/${runId}`
  db.docs.set(path, { ...db.docs.get(path), lease_until: "2026-01-01T00:00:00.000Z" })
}

for (const step of ["add", "undo"] as const) {
  for (const how of ["a refused write", "the server stopping"] as const) {
    test(`an ${step} stopped by ${how}, at every write in turn, ends the same once it is run again`, async () => {
      const { db: start, run } = step === "add" ? await planned() : await added()
      const go = () => (step === "add" ? instance().addCleanupBatch(run.id, ACTOR, VIEWER) : instance().undoAddBatch(run.id, ACTOR, VIEWER))
      const done = step === "add" ? "done" : "undone"
      const clean = memory.reset(start)
      await go()
      const want = stateOf(clean, run.id)
      const total = clean.writes
      assert.ok(total > 30)
      for (let k = 1; k <= total; k++) {
        const note = `${how}, write ${k} of ${total}`
        const db = memory.reset(start)
        if (how === "a refused write") db.failAt = k
        else db.deadFrom = k
        await go().catch(() => undefined)
        db.failAt = db.deadFrom = 0
        leaseEnds(db, run.id)
        if (runOf(db, run.id).status !== done) await go()
        assert.equal(runOf(db, run.id).status, done, note)
        assert.equal(stateOf(db, run.id), want, note)
      }
    })
  }
}

// ── 5. What someone did in the meantime ──────────────────────────────────────────────────────────────────────

test("between the plan and the add: added, restored or removed by someone else is left alone", async () => {
  const { db, run } = await planned()
  const s = instance()
  await s.ensurePerson(s.store, { contact: { name: "Ada By Hand", email: "ada@newfirm-example.test" }, source: "manual", at: AT, actor: "staff@example.test" })
  await s.ensurePerson(s.store, { contact: { name: "Bo Newcomer", email: "bo@elsewhere-example.test" }, source: "manual", at: AT, actor: "staff@example.test" })
  await s.restoreFromLookup(s.store, { kind: "person", id: "gone", actor: ACTOR, viewer: VIEWER, via: "admin" })
  await s.restoreFromLookup(s.store, { kind: "person", id: "quiet", actor: ACTOR, viewer: VIEWER, via: "admin" })
  await s.moveToLookup(s.store, { kind: "person", id: "quiet", reason: "removed", actor: ACTOR, viewer: VIEWER, via: "admin" })
  const p = await instance().addCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([p.done, p.skipped, p.finished], [4, 4, true])
  assert.equal(byName(db, "Ada By Hand").saved_by_run, undefined)
  assert.deepEqual(byName(db, "Bo Newcomer").emails, ["bo@elsewhere-example.test"])
  assert.equal(byName(db, "Quin Placeholder").archived?.reason, "removed")
})

test("undo leaves alone who was edited, moved or used since, and their company", async () => {
  const { db, run } = await added()
  const s = instance()
  const id = (name: string) => byName(db, name).id
  await s.editPersonRecord(s.store, await s.getCoreView(), id("Ada Newcomer"), { title: "Director" }, { actor: "staff@example.test", viewer: VIEWER, cohorts: [] })
  await s.moveToLookup(s.store, { kind: "person", id: id("Cy Newcomer"), reason: "removed", actor: ACTOR, viewer: VIEWER, via: "admin" })
  await s.ensureAffiliation(s.store, id("Fay Newcomer"), "firm", "works_at")
  await s.recordOnce(s.store, "a-note", { type: "note", source: "manual", occurred_at: AT, contact: {}, person_id: id("Quin Placeholder"), summary: "Called" }, "staff@example.test")
  await tick()
  const p = await instance().undoAddBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([p.done, p.skipped, p.finished, p.run.restored, p.run.undo_skipped], [5, 5, true, 5, 5])
  assert.deepEqual([byName(db, "Ada Newcomer").archived ?? null, byName(db, "Ada Newcomer").title], [null, "Director"], "edited")
  assert.equal(byDomain(db, "newfirm-example.test").archived ?? null, null, "her company stays with her")
  assert.equal(byName(db, "Cy Newcomer").archived?.reason, "removed", "moved: the mark someone set stands")
  assert.equal(byName(db, "Fay Newcomer").archived ?? null, null, "linked to a company by hand")
  assert.equal(byName(db, "Quin Placeholder").archived ?? null, null, "someone wrote a note on them")
  assert.equal(byName(db, "Bo Newcomer").archived?.run_id, run.id, "the rest are undone")
  assert.equal(byName(db, "Omar Placeholder").archived?.run_id, "earlier-move")
  assert.equal(byDomain(db, "harbor-example.test").archived?.run_id, "earlier-move")
})

test("someone edited after a stop is not touched again by the rerun", async () => {
  const { db, run } = await planned()
  // Stop as soon as the first person is saved.
  for (let k = 1; ![...db.all("crm_people").values()].some((p) => p.saved_by_run === run.id); k++) {
    db.writes = 0
    db.deadFrom = k
    leaseEnds(db, run.id)
    await instance().addCleanupBatch(run.id, ACTOR, VIEWER).catch(() => undefined)
  }
  db.deadFrom = 0
  leaseEnds(db, run.id)
  const [id] = [...db.all("crm_people")].find(([, p]) => p.saved_by_run === run.id)!
  await tick()
  const s = instance()
  await s.editPersonRecord(s.store, await s.getCoreView(), id, { name: "Edited Newcomer" }, { actor: "staff@example.test", viewer: VIEWER, cohorts: [] })
  const p = await instance().addCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([p.run.moved, p.run.skipped, p.finished], [8, 0, true])
  assert.equal(byName(db, "Edited Newcomer").id, id)
})

// ── 6 and 7. Beside a move, and the fixes ────────────────────────────────────────────────────────────────────

test("a move plan and an add plan: each replaces only its own kind, and neither runs the other's", async () => {
  const db = seed()
  const SCAN = { two_way_emails: ["nia@crm-example.test"], two_way_domains: [], two_way_names: [], customer_names: [], reviewed_ids: [] }
  const move = await instance().planCleanup({ actor: ACTOR, viewer: VIEWER, ...SCAN })
  const adds: string[] = []
  for (let i = 0; i < 12; i++) {
    await tick()
    adds.push((await instance().planAdd({ actor: ACTOR, ...REQUEST })).id)
  }
  const add = adds[adds.length - 1]
  assert.equal(runOf(db, move.id).status, "proposed", "an add plan leaves the move plan standing")
  assert.deepEqual(adds.map((id) => runOf(db, id).status), [...Array(11).fill("superseded"), "proposed"])
  const listed = await instance().listCleanupRuns()
  assert.deepEqual([listed.length, listed[0].id, listed[10].id], [11, add, move.id], "the ten newest, and the current move however old")

  await assert.rejects(instance().moveCleanupBatch(add, ACTOR, VIEWER), /This run adds people/)
  await assert.rejects(instance().undoCleanupBatch(add, ACTOR, VIEWER), /This run adds people/)
  await assert.rejects(instance().addCleanupBatch(move.id, ACTOR, VIEWER), /This run moves records/)
  await assert.rejects(instance().undoAddBatch(add, ACTOR, VIEWER), /This run is proposed/)
  await instance().addCleanupBatch(add, ACTOR, VIEWER)
  await tick()
  await instance().planCleanup({ actor: ACTOR, viewer: VIEWER, ...SCAN })
  assert.deepEqual([runOf(db, move.id).status, runOf(db, add).status], ["superseded", "done"])
  await assert.rejects(instance().addCleanupBatch(add, ACTOR, VIEWER), /This run is done/)
})

test("two clicks at once: one batch runs, the other is refused", async () => {
  const { db, run } = await planned()
  const s = instance()
  const both = await Promise.allSettled([s.addCleanupBatch(run.id, ACTOR, VIEWER), s.addCleanupBatch(run.id, ACTOR, VIEWER)])
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"])
  for (const name of ADDED) byName(db, name)
  assert.equal(runOf(db, run.id).moved, 8)
})

test("a restore by hand stopped at any write never leaves a link ended", async () => {
  const start = seed()
  const restore = () => {
    const s = instance()
    return s.restoreFromLookup(s.store, { kind: "person", id: "gone", actor: ACTOR, viewer: VIEWER, via: "admin" })
  }
  const clean = memory.reset(start)
  await restore()
  for (let k = 1; k <= clean.writes; k++) {
    const db = memory.reset(start)
    db.deadFrom = k
    await restore().catch(() => undefined)
    db.deadFrom = 0
    if (db.docs.get("crm_people/gone")!.archived) await restore()
    assert.equal(db.docs.get("crm_people/gone")!.archived ?? null, null)
    assert.equal(db.docs.get("crm_affiliations/l-omar")!.active, true, `write ${k} of ${clean.writes}`)
  }
})

test("the recount reads fresh: a server that read the lists before a run counts what the run did", async () => {
  const { run } = await planned()
  const screen = instance()
  const before = await screen.recountCleanup(VIEWER)
  assert.deepEqual([before.crm_people, before.crm_organizations, before.lookup_people], [2, 1, 3])
  // Another server adds; this one still holds its lists, which are kept for 30 seconds.
  await instance().addCleanupBatch(run.id, ACTOR, VIEWER)
  const after = await screen.recountCleanup(VIEWER)
  assert.deepEqual([after.crm_people, after.crm_organizations, after.lookup_people], [10, 3, 1])
})

test("a plan is refused when part of the CRM cannot be read, and when the list is empty, too long or no list", async () => {
  const s = instance()
  assert.throws(() => s.addRequest({}), /at least one person/)
  assert.throws(() => s.addRequest({ people: "ada" }), /must be a list/)
  assert.throws(() => s.addRequest({ people: Array(2001).fill({ email: "a@example.test" }) }), /at most 2,000/)
  assert.deepEqual(s.addRequest({ people: [{ email: " a@example.test ", name: " ", sources: ["inbox", 4, ""] }, null], restore_ids: ["x", 7] }), {
    people: [asked("a@example.test", undefined, ["inbox"]), asked("")],
    restore_ids: ["x"],
  })
  const db = seed()
  const real = db.collection.bind(db)
  db.collection = (path: string) => {
    if (path === "crm_clients") throw new Error("unavailable")
    return real(path)
  }
  await assert.rejects(instance().planAdd({ actor: ACTOR, ...REQUEST }), /could not be read/)
  assert.equal(db.all("crm_cleanup_runs").size, 0)
})

// ── 8. Founder only ──────────────────────────────────────────────────────────────────────────────────────────

test("only the founder can plan, add or undo: anyone else is refused and nothing is written", async () => {
  process.env.ADMIN_FOUNDER_EMAIL = ACTOR
  const { db, run } = await planned()
  type Session = { email: string; name: string; role: string; emailVerified: boolean } | null
  let session: Session = null
  instance()
  // The real decision on a session given here; reading one from a request is founder-guard.test.ts's and lib/auth's.
  const { founderDecision, founderEmails } = load("../founder-guard") as typeof import("../founder-guard")
  const requireFounder = async () => {
    const d = founderDecision(session as User | null, founderEmails())
    return d.allowed ? { session } : { error: d.error, status: d.status }
  }
  for (const [path, exports] of [
    ["../founder-guard", { founderDecision, founderEmails, requireFounder }],
    ["../auth", { isCrmSuperAdmin: async () => true }],
  ] as const) {
    const filename = load.resolve(path)
    load.cache[filename] = { id: filename, filename, loaded: true, exports } as unknown as NodeJS.Module
  }
  const post = (path: string) => {
    const { POST } = load(`../../app/api/admin/core/cleanup/${path}/route`) as { POST: (r: Request, ctx: unknown) => Promise<Response> }
    const body = JSON.stringify({ people: [{ email: "zed@newfirm-example.test", name: "Zed Newcomer", sources: ["inbox"] }] })
    return () => POST(new Request("https://example.test/api", { method: "POST", body }), { params: Promise.resolve({ runId: run.id }) })
  }
  const acts = { plan: post("add-plan"), add: post("[runId]/add"), undo: post("[runId]/undo") }
  const who = (email: string, role: string, emailVerified = true): Session => ({ email, name: "Someone", role, emailVerified })
  const before = stateOf(db, run.id)
  for (const [someone, status] of [
    [null, 401],
    [who("staff@example.test", "crm_only"), 403],
    [who("admin@example.test", "full_admin"), 403],
    [who("super@example.test", "crm_super_admin"), 403],
    [who(ACTOR, "full_admin", false), 403],
  ] as [Session, number][]) {
    session = someone
    for (const [act, go] of Object.entries(acts)) assert.equal((await go()).status, status, `${someone?.email ?? "signed out"}: ${act}`)
  }
  assert.equal(stateOf(db, run.id), before, "nothing is written")

  session = who(ACTOR, "full_admin")
  const made = await acts.plan()
  assert.equal(made.status, 201)
  const { data } = (await made.json()) as { data: Record<string, unknown> }
  assert.deepEqual([data.kind, data.status, data.total, data.left_out], ["add", "proposed", 1, []])
  assert.equal((await acts.add()).status, 409, "the plan it replaced no longer runs")
  assert.equal((await acts.undo()).status, 409)
})

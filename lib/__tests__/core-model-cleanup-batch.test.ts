/**
 * Offline. The Cleanup's batches (TSK-117; lib/core-model/cleanup-server.ts) rehearsed end to end on an in-memory
 * Firestore: the real plan, move and undo, with the real stores under them. Every name and address here is made up.
 *   1. records read from the old lists move as stored copies: the old rows are never written, the CRM and the Clients tab
 *      lose them, the Lookup shows them once, and Undo brings each back once;
 *   2. a stop anywhere: the move is stopped at every single write in turn, by a refused write and by the server stopping,
 *      then run again. It always ends the same: every record moved once, no second copy, none left half-saved;
 *   3. the same for Undo;
 *   4. a record someone edited after the plan or after a stop, and one whose address another record holds, are left alone;
 *   5. a run moves once: a second click, or one while a batch runs, is refused.
 *
 * Run: tsx --test lib/__tests__/core-model-cleanup-batch.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { sep } from "node:path"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"

const load = createRequire(__filename)
const memory = installMemoryFirestore(load)
const stub = load.resolve("../firebase-admin")

// The stores log each read; a rehearsal runs thousands.
console.log = () => {}
console.error = () => {}

/** The modules as a new server instance holds them: no cache survives from the last one. */
function instance() {
  for (const id of Object.keys(load.cache)) {
    if (id !== stub && !id.includes(`${sep}node_modules${sep}`) && !id.includes(`${sep}__tests__${sep}`)) delete load.cache[id]
  }
  return {
    ...(load("../core-model/cleanup-server") as typeof import("../core-model/cleanup-server")),
    ...(load("../core-model/read") as typeof import("../core-model/read")),
    ...(load("../core-model/client-rows") as typeof import("../core-model/client-rows")),
    editPersonRecord: (load("../core-model/edit") as typeof import("../core-model/edit")).editPersonRecord,
    store: (load("../core-model/firestore-store") as typeof import("../core-model/firestore-store")).firestoreCoreStore,
    getClients: (load("../firestore-crm") as typeof import("../firestore-crm")).getClients,
  }
}

const AT = "2026-01-10T15:00:00.000Z"
const ACTOR = "founder@example.test"
const VIEWER = { email: ACTOR, founder: true, superAdmin: true, role: "full_admin" } as unknown as import("../core-model/read").Viewer
const row = (over: Record<string, unknown>) => ({ status: "prospect", company_name: "", email: "", created_at: AT, updated_at: AT, ...over })

/** Old rows: three contacts at two companies and one with neither, a company with nobody on it, and one contact to keep. */
const ROWS: Record<string, Record<string, unknown>> = {
  c1: row({ name: "Pim Placeholder", company_name: "Northwind Example", email: "pim@northwind-example.test", phone: "210-555-0142" }),
  c2: row({ name: "Ada Sample", company_name: "Northwind Example LLC", contacts: [{ id: "k1", name: "Ada Sample", email: "ada@northwind-example.test", role: "Buyer" }] }),
  c3: row({ name: "Lee Invented", company_name: "Harbor Placeholder" , contacts: [{ id: "k1", name: "Lee Invented" }] }),
  c4: row({ name: "Quiet Placeholder", company_name: "Quiet Placeholder" }),
  c5: row({ name: "Ona Sample", company_name: "Southbay Example", email: "ona@southbay-example.test" }),
}
const REVIEWED = ["client:c1:primary", "client-contact:c2:k1", "client-contact:c3:k1", "client:c4"]
const SCAN = { two_way_emails: [], two_way_domains: [], two_way_names: [], customer_names: [], reviewed_ids: REVIEWED }

function seed(): MemoryFirestore {
  const db = memory.reset()
  for (const [id, data] of Object.entries(ROWS)) db.docs.set(`crm_clients/${id}`, structuredClone(data))
  return db
}

async function planned() {
  const db = seed()
  const run = await instance().planCleanup({ actor: ACTOR, viewer: VIEWER, ...SCAN })
  return { db, run }
}

/** The lease ends five minutes after a batch that never came back. */
const leaseEnds = (db: MemoryFirestore, runId: string) => {
  const path = `crm_cleanup_runs/${runId}`
  db.docs.set(path, { ...db.docs.get(path), lease_until: "2026-01-01T00:00:00.000Z" })
}

const names = (xs: { name: string }[]) => xs.map((x) => x.name).sort()

/** What must hold once a run is done, however often it stopped on the way. */
async function assertMoved(db: MemoryFirestore, runId: string, note: string) {
  const s = instance()
  const run = db.all("crm_cleanup_runs").get(runId)!
  assert.deepEqual([run.status, run.moved, run.skipped, run.cursor], ["done", run.total, 0, run.total], note)
  const people = [...db.all("crm_people").values()]
  const orgs = [...db.all("crm_organizations").values()]
  assert.deepEqual(names(people as { name: string }[]), ["Ada Sample", "Lee Invented", "Pim Placeholder"], `${note}: one copy each`)
  assert.deepEqual(names(orgs as { name: string }[]), ["Harbor Placeholder", "Northwind Example", "Quiet Placeholder"], `${note}: one copy each`)
  assert.ok([...people, ...orgs].every((r) => (r.archived as { run_id?: string })?.run_id === runId), `${note}: every copy is marked`)
  assert.equal(db.all("crm_affiliations").size, 3, `${note}: each person keeps their company`)
  const view = await s.rebuildVisibleCoreView(VIEWER)
  assert.deepEqual([names(view.people), names(view.organizations)], [["Ona Sample"], ["Southbay Example"]], `${note}: the CRM`)
  const lookup = await s.getLookupView(VIEWER)
  assert.deepEqual(names(lookup.people), ["Ada Sample", "Lee Invented", "Pim Placeholder"], `${note}: the Lookup`)
  assert.deepEqual((await s.withoutLookupRows(await s.getClients({ fresh: true }))).map((c) => c.id), ["c5"], `${note}: the Clients tab`)
  assertRowsUntouched(db, note)
}

function assertRowsUntouched(db: MemoryFirestore, note: string) {
  assert.deepEqual(Object.fromEntries(db.all("crm_clients")), ROWS, `${note}: the old rows`)
}

test("old lists: planned, moved and undone, with the old rows never written", async () => {
  const { db, run } = await planned()
  assert.equal(run.total, 6, "three people and three companies")
  assert.deepEqual(run.counts.old_lists, { people_stay: 1, people_move: 3, organizations_stay: 1, organizations_move: 3, held: 0 })
  assert.equal(db.all("crm_people").size + db.all("crm_organizations").size, 0, "a plan writes no contact")

  const moved = await instance().moveCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([moved.done, moved.skipped, moved.finished], [6, 0, true])
  await assertMoved(db, run.id, "one click")

  const undone = await instance().undoCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([undone.done, undone.finished, undone.run.status], [6, true, "undone"])
  await assertBack(db, "undo")
})

async function assertBack(db: MemoryFirestore, note: string) {
  const s = instance()
  const view = await s.rebuildVisibleCoreView(VIEWER)
  assert.deepEqual(names(view.people), ["Ada Sample", "Lee Invented", "Ona Sample", "Pim Placeholder"], `${note}: once each`)
  assert.deepEqual(names(view.organizations), ["Harbor Placeholder", "Northwind Example", "Quiet Placeholder", "Southbay Example"], `${note}: once each`)
  assert.equal(view.affiliations.length, 4, `${note}: everyone is back at their company`)
  assert.equal((await s.getLookupView(VIEWER)).people.length, 0, note)
  assert.equal((await s.withoutLookupRows(await s.getClients({ fresh: true }))).length, 5, `${note}: the Clients tab`)
  assertRowsUntouched(db, note)
}

test("a small batch size: the run carries on from its cursor", async () => {
  const { db, run } = await planned()
  for (let i = 0; i < 3; i++) await instance().moveCleanupBatch(run.id, ACTOR, VIEWER, 2)
  await assertMoved(db, run.id, "three clicks of two")
})

for (const how of ["a refused write", "the server stopping"] as const) {
  const stopAt = (db: MemoryFirestore, k: number) => {
    db.writes = 0
    db.failAt = how === "a refused write" ? k : 0
    db.deadFrom = how === "the server stopping" ? k : 0
  }
  const carryOn = (db: MemoryFirestore, runId: string) => {
    db.failAt = db.deadFrom = 0
    leaseEnds(db, runId)
  }

  test(`a move stopped by ${how}, at every write in turn, ends the same once it is run again`, async () => {
    const clean = await planned()
    clean.db.writes = 0
    await instance().moveCleanupBatch(clean.run.id, ACTOR, VIEWER)
    const total = clean.db.writes
    assert.ok(total > 20)
    for (let k = 1; k <= total; k++) {
      const { db, run } = await planned()
      stopAt(db, k)
      await instance().moveCleanupBatch(run.id, ACTOR, VIEWER).catch(() => undefined)
      carryOn(db, run.id)
      if (db.all("crm_cleanup_runs").get(run.id)!.status !== "done") await instance().moveCleanupBatch(run.id, ACTOR, VIEWER)
      await assertMoved(db, run.id, `${how}, write ${k} of ${total}`)
    }
  })

  test(`an undo stopped by ${how}, at every write in turn, ends the same once it is run again`, async () => {
    const start = async () => {
      const p = await planned()
      await instance().moveCleanupBatch(p.run.id, ACTOR, VIEWER)
      return p
    }
    const clean = await start()
    clean.db.writes = 0
    await instance().undoCleanupBatch(clean.run.id, ACTOR, VIEWER)
    const total = clean.db.writes
    for (let k = 1; k <= total; k++) {
      const { db, run } = await start()
      stopAt(db, k)
      await instance().undoCleanupBatch(run.id, ACTOR, VIEWER).catch(() => undefined)
      carryOn(db, run.id)
      if (db.all("crm_cleanup_runs").get(run.id)!.status !== "undone") await instance().undoCleanupBatch(run.id, ACTOR, VIEWER)
      assert.equal(db.all("crm_cleanup_runs").get(run.id)!.status, "undone")
      await assertBack(db, `${how}, write ${k} of ${total}`)
    }
  })
}

test("a record someone edited after the plan is left alone", async () => {
  const { db, run } = await planned()
  const s = instance()
  await s.editPersonRecord(s.store, await s.getCoreView(), "client:c1:primary", { title: "Director" }, { actor: "staff@example.test", viewer: VIEWER, cohorts: [] })
  const moved = await instance().moveCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([moved.done, moved.skipped], [5, 1])
  const pim = [...db.all("crm_people").values()].filter((p) => p.name === "Pim Placeholder")
  assert.equal(pim.length, 1)
  assert.ok(!pim[0].archived, "still in the CRM")
  assert.equal(pim[0].title, "Director")
})

test("a copy someone edited after the run stopped is left alone", async () => {
  const { db, run } = await planned()
  // Stop as soon as the first copy is saved: the claim and the notes come before it.
  for (db.writes = 0, db.deadFrom = 1; db.all("crm_people").size === 0; db.deadFrom++) {
    db.writes = 0
    leaseEnds(db, run.id)
    await instance().moveCleanupBatch(run.id, ACTOR, VIEWER).catch(() => undefined)
  }
  db.deadFrom = 0
  leaseEnds(db, run.id)
  const [id, copy] = [...db.all("crm_people")][0]
  assert.ok(!copy.archived, "saved, not yet marked")
  await new Promise((r) => setTimeout(r, 5))
  const s = instance()
  await s.editPersonRecord(s.store, await s.getCoreView(), id, { title: "Director" }, { actor: "staff@example.test", viewer: VIEWER, cohorts: [] })
  const moved = await instance().moveCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([moved.run.moved, moved.run.skipped, moved.finished], [5, 1, true])
  const after = db.all("crm_people").get(id)!
  assert.deepEqual([after.title, after.archived], ["Director", undefined], "still in the CRM, as edited")
})

test("an old row behind a stored company: the company moves once, and the row does not bring it back", async () => {
  const db = seed()
  db.docs.set("crm_organizations/stored1", { name: "Quiet Placeholder", roles: [], visibility: "business", legacy_refs: [], created_at: AT, updated_at: AT })
  const run = await instance().planCleanup({ actor: ACTOR, viewer: VIEWER, ...SCAN, reviewed_ids: ["stored1"] })
  assert.equal(run.total, 1)
  const moved = await instance().moveCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([moved.done, moved.finished], [1, true])
  assert.equal(db.all("crm_organizations").size, 1, "no second copy")
  assert.ok(!names((await instance().rebuildVisibleCoreView(VIEWER)).organizations).includes("Quiet Placeholder"))
  await instance().undoCleanupBatch(run.id, ACTOR, VIEWER)
  assert.equal(names((await instance().rebuildVisibleCoreView(VIEWER)).organizations).filter((n) => n === "Quiet Placeholder").length, 1)
  assertRowsUntouched(db, "stored company")
})

test("a record whose address another stored record holds is left alone, and nothing is half saved", async () => {
  const { db, run } = await planned()
  const { emailClaimId } = load("../core-model/firestore-util") as typeof import("../core-model/firestore-util")
  db.docs.set(`crm_person_emails/${emailClaimId("pim@northwind-example.test")}`, { email: "pim@northwind-example.test", person_id: "elsewhere", at: AT })
  const moved = await instance().moveCleanupBatch(run.id, ACTOR, VIEWER)
  assert.deepEqual([moved.done, moved.skipped, moved.finished], [5, 1, true])
  assert.equal([...db.all("crm_people").values()].filter((p) => p.name === "Pim Placeholder").length, 0)
  assert.ok(names((await instance().rebuildVisibleCoreView(VIEWER)).people).includes("Pim Placeholder"), "still in the CRM, from the old row")
})

test("a run moves once: a second click, or one while a batch runs, is refused", async () => {
  const { db, run } = await planned()
  const s = instance()
  const both = await Promise.allSettled([s.moveCleanupBatch(run.id, ACTOR, VIEWER), s.moveCleanupBatch(run.id, ACTOR, VIEWER)])
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"])
  await assertMoved(db, run.id, "two clicks at once")
  await assert.rejects(instance().moveCleanupBatch(run.id, ACTOR, VIEWER), /This run is done/)
  await instance().undoCleanupBatch(run.id, ACTOR, VIEWER)
  await assert.rejects(instance().moveCleanupBatch(run.id, ACTOR, VIEWER), /This run is undone/)
})

test("the connector's fresh view (TSK-116) reads the leads and clients again, and says when one could not be read", async () => {
  const db = seed()
  const s = instance()
  const phones = async (fresh: boolean) => (await s.crmAndLookupFor(VIEWER, { fresh })).crm.people.find((p) => p.name === "Pim Placeholder")?.phones
  assert.deepEqual(await phones(true), ["210-555-0142"])
  // Another server instance changes the row: this one's 30-second lists still hold the old number.
  db.docs.set("crm_clients/c1", { ...structuredClone(ROWS.c1), phone: "210-555-0143" })
  assert.deepEqual(await phones(false), ["210-555-0142"])
  assert.deepEqual(await phones(true), ["210-555-0143"])

  // Over quota, the client list reads as empty everywhere else; here it is named, so a contact write is refused.
  const collection = db.collection
  db.collection = function (this: MemoryFirestore, path: string) {
    const c = collection.call(this, path)
    return path === "crm_clients" ? Object.assign(Object.create(c), { get: async () => { throw Object.assign(new Error("Quota exceeded"), { code: 8 }) } }) : c
  } as typeof db.collection
  const over = await s.crmAndLookupFor(VIEWER, { fresh: true })
  assert.deepEqual([over.warnings, await s.getClients({ fresh: true })], [["Clients could not be read"], []])
  await assert.rejects(s.getClients({ fresh: true, strict: true }))
})

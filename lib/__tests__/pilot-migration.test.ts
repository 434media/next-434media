/**
 * Offline. Polí slice 4b, the pilot migration (founder, 2026-12-05, "approved, 12-21"): the mapping, the skip list,
 * unmapped assignees, likely duplicates, idempotency (a second run writes nothing), the TSK reference taken in the
 * create transaction, one ledger task per run, and rollback of untouched tasks only. Fixtures are shaped like the
 * pilot's `crm_tasks` documents (types/crm-types.ts Task, comments holding Polí's notes). No network, no Firestore.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { AGENT_TASKS_COLLECTION, verifyChain, type AgentTask } from "../agent/ledger"
import { REF_COUNTER_COLLECTION, refCounterDocId } from "../record-refs"
import {
  MIGRATION_SOURCE, mapComments, mapPilotTask, parseSkip, pilotState, planMigration, resolvePerson, rollbackDecision, similarTitles,
  type PilotTask, type RosterPerson,
} from "../pilot-migration"
import { CRM_TASKS, MigrationRefused, dryRun, rollbackMigration, writeMigration, type PilotDeps } from "../pilot-migration-server"
import { openTaskRows } from "../connector-434/work"
import { assignedTaskRows } from "../core-model/waiting"
import { MemoryAgentDb } from "./helpers/agent-db"

const NOW = "2026-12-06T15:00:00.000Z"
const ROSTER: RosterPerson[] = [
  { id: "founder01", name: "Founder Person", email: "founder@434media.com" },
  { id: "staff01", name: "Staff Person", email: "staff@434media.com" },
  { id: "other01", name: "Other Member", email: "other@434media.com" },
]

const pilotTask = (id: string, over: Record<string, unknown> = {}): PilotTask => ({
  id,
  data: {
    id,
    title: `Pilot task ${id}`,
    description: "From the pilot",
    assigned_to: "Staff Person",
    requester_id: "founder@434media.com",
    status: "not_started",
    priority: "high",
    due_date: "2026-12-12",
    tags: ["cos-intake"],
    created_at: "2026-11-01T10:00:00.000Z",
    updated_at: "2026-11-02T10:00:00.000Z",
    comments: [
      { id: "poli_note_" + "a".repeat(64), content: "Poli progress note (agent-recorded)\n\nCalled the vendor.", author_name: "Poli (CoS agent)", author_email: "poli-agent@agent.invalid", created_at: "2026-11-03T10:00:00.000Z" },
      { id: "c2", content: "Thanks", author_name: "Staff Person", author_email: "staff@434media.com", created_at: "2026-11-04T10:00:00.000Z" },
    ],
    ...over,
  },
})

const PILOT: PilotTask[] = [
  pilotTask("p1"),
  pilotTask("p2", { assigned_to: "founder@434media.com", title: "Renew the domain" }),
  pilotTask("p3", { status: "completed" }),
  pilotTask("p4", { status: "deferred" }),
  pilotTask("p5", { assigned_to: "Nobody Known" }),
  pilotTask("p6", { status: "in_progress", assigned_to: "staff" }),
]

function deps(db: MemoryAgentDb, pilot = PILOT): PilotDeps {
  return {
    db,
    now: () => NOW,
    readPilot: async () => pilot,
    roster: async () => ROSTER,
    tasksWhere: async (field, value, limit) =>
      [...db.col(CRM_TASKS).entries()]
        .map(([id, data]) => ({ id, data: structuredClone(data) as Record<string, unknown> }))
        .filter(({ data }) => data[field] === value)
        .slice(0, limit),
  }
}

test("states, in the pilot's own store: completed is closed, deferred is cancelled, archived is its own, the rest are open", () => {
  assert.equal(pilotState({ status: "not_started" }), "open")
  assert.equal(pilotState({ status: "blocked" }), "open")
  assert.equal(pilotState({ status: "completed" }), "closed")
  assert.equal(pilotState({ status: "deferred" }), "cancelled")
  assert.equal(pilotState({ status: "in_progress", is_archived: true }), "archived")
})

test("people resolve by address, full name, then a first name only one person has", () => {
  assert.equal(resolvePerson("STAFF@434media.com", ROSTER)?.id, "staff01")
  assert.equal(resolvePerson("staff person", ROSTER)?.id, "staff01")
  assert.equal(resolvePerson("Founder", ROSTER)?.id, "founder01")
  assert.equal(resolvePerson("Nobody Known", ROSTER), null)
  assert.equal(resolvePerson("", ROSTER), null)
  const twins = [...ROSTER, { id: "staff02", name: "Staff Other", email: "s2@434media.com" }]
  assert.equal(resolvePerson("Staff", twins), null)
})

test("mapping: fields, roster names, comments with author and time, provenance and the pilot id", () => {
  const r = mapPilotTask(PILOT[0], ROSTER[1], ROSTER[0], "TSK-9", NOW)
  assert.equal(r.ref, "TSK-9")
  assert.equal(r.title, "Pilot task p1")
  assert.equal(r.description, "From the pilot")
  assert.equal(r.assigned_to, "Staff Person")
  assert.equal(r.assigned_by, "Founder Person")
  assert.equal(r.status, "not_started")
  assert.equal(r.priority, "high")
  assert.equal(r.due_date, "2026-12-12")
  assert.equal(r.source, MIGRATION_SOURCE)
  assert.equal(r.pilot_task_id, "p1")
  assert.equal(r.pilot_created_at, "2026-11-01T10:00:00.000Z")
  assert.equal(r.migrated_at, NOW)
  assert.equal(r.updated_at, NOW)
  assert.deepEqual(r.tags, ["cos-intake", "pilot"])
  const comments = r.comments as Record<string, string>[]
  assert.equal(comments.length, 2)
  assert.equal(comments[0].author_name, "Poli (CoS agent)")
  assert.equal(comments[0].created_at, "2026-11-03T10:00:00.000Z")
  assert.match(comments[0].content, /Called the vendor/)
  assert.deepEqual(mapComments([null, { content: "" }, "x", { content: "kept" }]).map((c) => c.content), ["kept"])
  // an unknown status or priority falls back; a bad due date is dropped
  const odd = mapPilotTask(pilotTask("px", { status: "weird", priority: "x", due_date: "soon" }), ROSTER[1], null, "TSK-1", NOW)
  assert.equal(odd.status, "not_started")
  assert.equal(odd.priority, "medium")
  assert.equal(odd.due_date, undefined)
  assert.equal(odd.assigned_by, "Staff Person")
})

test("plan: closed and cancelled are counted, never created; skip and unmapped are reported", () => {
  const plan = planMigration(PILOT, ROSTER, [], ["p6"], new Set())
  assert.deepEqual(plan.counts, { total: 6, open: 4, closed: 1, cancelled: 1, archived: 0, skipped: 1, unmapped: 1, already: 0, toCreate: 2 })
  assert.deepEqual(plan.toCreate.map((p) => [p.pilotId, p.docId, p.assignee]), [["p1", "pilot_p1", "Staff Person"], ["p2", "pilot_p2", "Founder Person"]])
  assert.deepEqual(plan.unmapped, [{ pilotId: "p5", title: "Pilot task p5", assignedTo: "Nobody Known" }])
})

test("plan: a likely duplicate is an open CRM task with the same assignee and a similar title", () => {
  const main = [
    { id: "m1", data: { title: "Renew the domain name", assigned_to: "Founder Person", status: "not_started", ref: "TSK-3" } },
    { id: "m2", data: { title: "Renew the domain", assigned_to: "Staff Person", status: "not_started" } },
    { id: "m3", data: { title: "Renew the domain", assigned_to: "Founder Person", status: "completed" } },
  ]
  const plan = planMigration(PILOT, ROSTER, main, [], new Set())
  assert.deepEqual(plan.likelyDuplicates, [{ pilotId: "p2", title: "Renew the domain", mainId: "m1", mainRef: "TSK-3", mainTitle: "Renew the domain name" }])
  assert.equal(similarTitles("Call the venue about load-in", "Call venue about the load in"), true)
  assert.equal(similarTitles("Call the venue", "Send the invoice"), false)
})

test("skip list: pilot ids only", () => {
  assert.deepEqual(parseSkip(undefined), [])
  assert.deepEqual(parseSkip(["p1", "p1", "p2"]), ["p1", "p2"])
  assert.equal(parseSkip("p1"), null)
  assert.equal(parseSkip(["../x"]), null)
})

test("dry run writes nothing", async () => {
  const db = new MemoryAgentDb()
  const plan = await dryRun(deps(db), [])
  assert.equal(plan.counts.toCreate, 3)
  assert.equal(db.commits, 0)
})

test("write refuses while any open task is unmapped, and writes nothing", async () => {
  const db = new MemoryAgentDb()
  await assert.rejects(writeMigration(deps(db), []), (e: unknown) => e instanceof MigrationRefused && e.code === "unmapped")
  assert.equal(db.commits, 0)
})

test("write: one transaction, TSK references from the counter, one ledger task for the run; a repeat writes nothing", async () => {
  const db = new MemoryAgentDb()
  db.col(REF_COUNTER_COLLECTION).set(refCounterDocId("TSK"), { next: 40 })
  const out = await writeMigration(deps(db), ["p5"])
  assert.equal(db.commits, 1)
  assert.deepEqual(out.created.map((c) => [c.pilotId, c.id, c.ref]), [["p1", "pilot_p1", "TSK-40"], ["p2", "pilot_p2", "TSK-41"], ["p6", "pilot_p6", "TSK-42"]])
  assert.equal((db.get<{ next: number }>(REF_COUNTER_COLLECTION, refCounterDocId("TSK")))!.next, 43)
  const p6 = db.get<Record<string, unknown>>(CRM_TASKS, "pilot_p6")!
  assert.equal(p6.status, "in_progress")
  assert.equal(p6.assigned_to, "Staff Person")
  assert.equal(db.get(CRM_TASKS, "pilot_p3"), undefined)
  assert.equal(db.get(CRM_TASKS, "pilot_p4"), undefined)
  const tasks = [...db.col(AGENT_TASKS_COLLECTION).values()] as AgentTask[]
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].state, "done")
  const entries = db.entries(tasks[0].id)
  assert.deepEqual(entries.map((e) => e.kind), ["task_created", "run_started", "edit_applied"])
  assert.equal(entries[2].reasonCode, "pilot-migrated")
  assert.match(entries[2].hashes?.input ?? "", /^[0-9a-f]{64}$/)
  assert.equal(verifyChain(entries).ok, true)
  // the ledger keeps ids and hashes, never the tasks' text
  assert.doesNotMatch(JSON.stringify(entries), /Pilot task|From the pilot|vendor/)

  await assert.rejects(writeMigration(deps(db), ["p5"]), (e: unknown) => e instanceof MigrationRefused && e.code === "nothing")
  assert.equal(db.commits, 1)
  const again = await dryRun(deps(db), ["p5"])
  assert.equal(again.counts.already, 3)
})

test("write refuses an open task with no due date, naming it, and writes nothing (TSK-184)", async () => {
  const db = new MemoryAgentDb()
  const pilot = [pilotTask("p1"), pilotTask("p7", { due_date: "" }), pilotTask("p8", { due_date: "soon" }), pilotTask("p9", { status: "completed", due_date: "" })]
  await assert.rejects(writeMigration(deps(db, pilot), []), (e: unknown) => e instanceof MigrationRefused && e.code === "undated" && /2 open pilot task\(s\) have no due date: p7, p8\./.test(e.message))
  assert.equal(db.commits, 0)
  // Skipped, as an unmapped one is, the rest goes through.
  assert.deepEqual((await writeMigration(deps(db, pilot), ["p7", "p8"])).created.map((c) => c.pilotId), ["p1"])
})

test("write: a task a racing run already created is left alone", async () => {
  const db = new MemoryAgentDb()
  db.col(CRM_TASKS).set("pilot_p1", { title: "already here" })
  // not found by the source query (no source field), so it is planned, then found in the transaction
  const out = await writeMigration(deps(db), ["p5"])
  assert.deepEqual(out.alreadyMigrated, ["p1"])
  assert.equal(db.get<Record<string, unknown>>(CRM_TASKS, "pilot_p1")!.title, "already here")
  assert.equal(out.created.length, 2)
})

test("rollback puts away only untouched migrated tasks, with one ledger task", async () => {
  const db = new MemoryAgentDb()
  await writeMigration(deps(db), ["p5"])
  // someone edits p2 through the CRM (its updater stamps updated_at)
  const p2 = db.get<Record<string, unknown>>(CRM_TASKS, "pilot_p2")!
  db.col(CRM_TASKS).set("pilot_p2", { ...p2, status: "in_progress", updated_at: "2026-12-07T09:00:00.000Z" })
  db.col(CRM_TASKS).set("m1", { title: "Not migrated", status: "not_started" })
  const out = await rollbackMigration({ ...deps(db), now: () => "2026-12-08T00:00:00.000Z" })
  assert.deepEqual(out.archived, ["pilot_p1", "pilot_p6"])
  assert.deepEqual(out.edited, ["pilot_p2"])
  const p1 = db.get<Record<string, unknown>>(CRM_TASKS, "pilot_p1")!
  // Completed, the only status that takes a row off the open lists, and marked as put away rather than done (TSK-184).
  assert.equal(p1.status, "completed")
  assert.equal(p1.completed_date, "2026-12-08T00:00:00.000Z")
  assert.equal(p1.is_archived, true)
  assert.equal(p1.pilot_rolled_back_at, "2026-12-08T00:00:00.000Z")
  for (const id of ["pilot_p1", "pilot_p6"]) {
    const put = { id, data: db.get<Record<string, unknown>>(CRM_TASKS, id)! }
    assert.deepEqual(openTaskRows([put], "Staff Person"), [], `${id} is on no connector list`)
    assert.deepEqual(assignedTaskRows([put], { name: "Staff Person" }, new Set(), "2026-12-08"), [], `${id} is not on To do`)
  }
  assert.equal(db.get<Record<string, unknown>>(CRM_TASKS, "pilot_p2")!.status, "in_progress")
  assert.equal(db.get<Record<string, unknown>>(CRM_TASKS, "m1")!.status, "not_started")
  const tasks = [...db.col(AGENT_TASKS_COLLECTION).values()] as AgentTask[]
  assert.equal(tasks.length, 2)
  const rb = tasks.find((t) => t.id.startsWith("pilot-rollback-"))!
  assert.equal(db.entries(rb.id)[2].reasonCode, "pilot-rolled-back")
  // a second rollback finds nothing left to put away and records nothing
  const second = await rollbackMigration({ ...deps(db), now: () => "2026-12-09T00:00:00.000Z" })
  assert.equal(second.runId, null)
  assert.deepEqual(second.already, ["pilot_p1", "pilot_p6"])
  assert.equal(rollbackDecision(null), "not-migrated")
})

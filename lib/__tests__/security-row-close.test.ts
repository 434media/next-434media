/**
 * Offline. TSK-115 (founder, 2026-12-15, "Yes, build it"): no agent path closes an open security-check row on the
 * founder's To do. The daily security check closes it once the fix is confirmed, or the founder by hand in the admin's
 * task drawer. Covered here, every one on the in-memory store:
 *  - the 434 connector's close_task (the founder, an admin, a Slack `done`), on the first read and on the read again
 *    inside the transaction;
 *  - log_sent_email, which completes the task it logs against;
 *  - update_task, which already lets a security row take next_owner only (confirmed, not changed);
 *  - the Ask panel's task edit, and its Undo when the Undo would close the row again;
 *  - an undo_task_edit that would close one (the shared backstop, with the connector's code).
 * Ordinary rows close exactly as before. The daily check writes to Firestore directly (434-context
 * `04 Build/security_closed_loop.py`) and the drawer uses the admin task route; neither goes through this code.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readOpenDocs } from "../agent/poli-server"
import { SECURITY_CLOSE_REFUSAL, SECURITY_SOURCE, closesSecurityRow } from "../agent/poli"
import { founderRowKeys } from "../founder-rows"
import { SLACK_VIA, TASK_TOOLS_FLOOR, WorkRefused, closeRefusal, sentRefusal } from "../connector-434/work"
import { closeConnectorTask, logEmail, logSentEmail, undoConnectorTaskEdit, updateConnectorTask, type WorkDeps } from "../connector-434/work-server"
import { AskRefused, TASKS_COLLECTION, applyTaskEdit, undoTaskEdit } from "../ask/edits"
import { AGENT_TASKS_COLLECTION, newTask, type AgentTask } from "../agent/ledger"
import { createTask } from "../agent/ledger-server"
import { buildMessageRecord } from "../core-model/messages"
import { MemoryAgentDb } from "./helpers/agent-db"
import { tasksIn } from "./helpers/tasks-collection"

const NOW = "2026-12-15T15:00:00.000Z"
const at = (s: number) => new Date(Date.parse(NOW) + s * 1000).toISOString()
const PUBLISHED = TASK_TOOLS_FLOOR
const ME = { actor: "founder", assignee: "Marcos", email: "founder@434media.com" }
const ADMIN = { actor: "member:admin01", assignee: "Admin Person", email: "admin@434media.com", admin: true }
const STAFF = { actor: "member:staff01", assignee: "Staff Person", email: "staff@434media.com" }

/** A security row as the daily check writes it: no assignee, no reference of its own unless one was given since. */
const securityRow = (over: Record<string, unknown> = {}) => ({
  ref: "TSK-20", title: "High security finding SP-27", source: SECURITY_SOURCE, status: "not_started", assigned_by: "Security daily check",
  due_date: "2026-12-20", security: { finding: "SP-27", severity: "high", due: "2026-12-20", link: "https://github.com/434media/434-context/blob/abc1234/05%20Run%20Logs/security/434_Security_Log.md#L9", overdue: false },
  ...over,
})

function workDeps(db: MemoryAgentDb, over: Partial<WorkDeps> = {}): WorkDeps {
  let n = 0
  const messages = db.col("crm_activities")
  return {
    recordMessage: async (m) => {
      const rec = buildMessageRecord(m)
      const duplicate = messages.has(rec.id)
      if (!duplicate) messages.set(rec.id, rec.activity)
      return { recorded: true, id: rec.id, duplicate }
    },
    db,
    now: () => NOW,
    newId: () => `task${++n}`,
    controls: async () => ({ stopped: false, skills: { "chief-of-staff": "proof" } }),
    publishedVersion: async () => PUBLISHED,
    // The founder's rows reach no one else (TSK-113; lib/founder-rows.ts): his keys, read for any other caller.
    founderRowKeys: async () => founderRowKeys(["founder@434media.com"], ["Marcos"]),
    recentTasks: async (since) => [...db.col(AGENT_TASKS_COLLECTION).values()].map((t) => t as AgentTask).filter((t) => t.createdAt >= since),
    tasksWhere: async (field, value, limit) =>
      [...db.col("crm_tasks").entries()]
        .map(([id, data]) => ({ id, data: data as Record<string, unknown> }))
        .filter(({ data }) => data[field] === value)
        .slice(0, limit),
    openTasks: () => readOpenDocs(tasksIn(db.col("crm_tasks"))),
    ...over,
  }
}

const refusedWith = (code: string, re?: RegExp) => (e: unknown) => {
  assert.ok(e instanceof WorkRefused, String(e))
  assert.equal(e.code, code, e.message)
  if (re) assert.match(e.message, re)
  return true
}
const row = (db: MemoryAgentDb, id: string) => db.get<Record<string, unknown>>("crm_tasks", id)!
const ledgerOf = (db: MemoryAgentDb, objective: string) => [...db.col(AGENT_TASKS_COLLECTION).values()].map((t) => t as AgentTask).filter((t) => t.objective === objective)
const close = (ref: string) => ({ ref, note: "Fixed: the key was rotated.", skill_version: PUBLISHED })

test("the rule: completing an open security row closes it, whatever open status it has; any other status, a completed row or another task does not", () => {
  const open = securityRow()
  assert.equal(closesSecurityRow(open, "completed"), true)
  for (const s of ["not_started", "in_progress", "blocked", undefined, null, ""]) assert.equal(closesSecurityRow(open, s), false, String(s))
  // A row stored with an unknown status, or as deferred before that was dropped, is open, so it is protected too (TSK-184).
  for (const st of ["in_progress", "blocked", "parked", "deferred"]) assert.equal(closesSecurityRow(securityRow({ status: st }), "completed"), true, st)
  assert.equal(closesSecurityRow(securityRow({ status: "completed" }), "completed"), false, "already closed: nothing to close")
  for (const source of ["poli", "connector", "", undefined]) assert.equal(closesSecurityRow({ ...open, source }, "completed"), false, String(source))
  assert.equal(closesSecurityRow(null, "completed"), false)
  // Who closes it is named in the refusal.
  assert.match(SECURITY_CLOSE_REFUSAL, /daily security check closes it once the fix is confirmed/)
  assert.match(SECURITY_CLOSE_REFUSAL, /founder closes it by hand in the admin's task drawer/)
  assert.match(SECURITY_CLOSE_REFUSAL, /Nothing was written\.$/)
})

test("close_task: the founder is refused on an open security row, with the plain code security-row, and anyone else finds no task; nothing is written", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("s1", securityRow())
  const before = row(db, "s1")
  for (const who of [ME, { ...ME, admin: true }]) {
    await assert.rejects(closeConnectorTask(workDeps(db), who, close("TSK-20")), refusedWith("security-row", /daily security check/), who.actor)
  }
  // Anyone else, an admin included, does not see the founder's row at all: it reads as no task (TSK-113).
  for (const who of [ADMIN, STAFF]) {
    await assert.rejects(closeConnectorTask(workDeps(db), who, close("TSK-20")), refusedWith("not-found"), who.actor)
  }
  assert.deepEqual(row(db, "s1"), before, "the row is untouched: no status, no closed mark, no comment")
  assert.equal(ledgerOf(db, "connector-close-task").length, 0, "no ledger task")
  // The pure check agrees, for every closer.
  assert.equal(closeRefusal(securityRow(), { assignee: "Marcos", admin: true })?.code, "security-row")
  assert.equal(closeRefusal(securityRow(), { assignee: "Marcos", admin: false, founderSources: [SECURITY_SOURCE] })?.code, "security-row")
})

test("close_task: a Slack `done` (the Slack caller, under its own provenance) is refused the same way", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("s1", securityRow())
  await assert.rejects(
    closeConnectorTask(workDeps(db), { ...ME, admin: true, via: SLACK_VIA }, { ref: "TSK-20", note: "done from Slack", skill_version: SLACK_VIA }),
    refusedWith("security-row"),
  )
  assert.equal(row(db, "s1").status, "not_started")
})

test("close_task: ordinary rows, Polí rows and a security row already closed behave exactly as before", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("t1", { ref: "TSK-1", title: "Reorder supplies", assigned_to: "Marcos", status: "not_started" })
  db.col("crm_tasks").set("p1", { ref: "TSK-2", title: "From Polí", source: "poli", status: "not_started" })
  db.col("crm_tasks").set("s2", securityRow({ ref: "TSK-21", status: "completed" }))
  assert.deepEqual(await closeConnectorTask(workDeps(db), ME, close("TSK-1")), { ref: "TSK-1", closed: true, for_other: false })
  assert.deepEqual(await closeConnectorTask(workDeps(db, { now: () => at(1) }), ME, close("TSK-2")), { ref: "TSK-2", closed: true, for_other: false })
  assert.equal(row(db, "t1").status, "completed")
  assert.equal(row(db, "p1").status, "completed")
  await assert.rejects(closeConnectorTask(workDeps(db, { now: () => at(2) }), ME, close("TSK-21")), refusedWith("closed"))
})

test("close_task: the read again inside the transaction decides; a row that is a security row there is refused", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("s1", securityRow())
  // The first read (before the transaction) is stale: it shows the founder's own ordinary task under the same reference.
  const stale = workDeps(db, { tasksWhere: async () => [{ id: "s1", data: { ref: "TSK-20", title: "Rotate a key", assigned_to: "Marcos", status: "not_started" } }] })
  await assert.rejects(closeConnectorTask(stale, ME, close("TSK-20")), refusedWith("security-row"))
  assert.equal(row(db, "s1").status, "not_started")
  assert.equal(row(db, "s1").closed, undefined)
  assert.equal(ledgerOf(db, "connector-close-task").length, 0)
})

const mail = (ref: string, id = "18c2f0a9b7d1e3f4") => ({
  ref, to: ["vendor@example.com"], subject: "Re: the key", text: "Rotated it this morning.\n\nV/r,\n\n-M\n\nSent by Polí 🧸",
  sent_at: at(-60), gmail_message_id: id, skill_version: PUBLISHED,
})

test("log_sent_email: a security row assigned to the caller is never completed by logging a send; the email goes to log_email instead", async () => {
  const db = new MemoryAgentDb()
  // Assigned to him by hand in the drawer, the one way such a row gains an assignee.
  db.col("crm_tasks").set("s1", securityRow({ assigned_to: "Marcos" }))
  await assert.rejects(logSentEmail(workDeps(db), ME, mail("TSK-20")), refusedWith("security-row", /store it with log_email/))
  assert.equal(row(db, "s1").status, "not_started")
  assert.equal(row(db, "s1").sent, undefined)
  assert.equal(db.col("crm_activities").size, 0, "refused before the message is stored")
  assert.equal(ledgerOf(db, "connector-log-sent").length, 0)
  // The way the refusal names: the email is stored on the contact, and the row stays open.
  const logged = await logEmail(workDeps(db), ME, { ...mail("TSK-20"), ref: undefined } as never)
  assert.equal(logged.recorded, true)
  assert.equal(row(db, "s1").status, "not_started")
  // The pure check: a closed security row is the existing refusal; an ordinary own row still takes the send.
  assert.equal((sentRefusal(securityRow({ assigned_to: "Marcos", status: "completed" }), "Marcos", "x1y2z3a4") as WorkRefused).code, "closed")
  assert.equal(sentRefusal({ ref: "TSK-1", assigned_to: "Marcos", status: "not_started" }, "Marcos", "x1y2z3a4"), null)
})

test("log_sent_email: the read again inside the transaction refuses a row that is a security row there", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("s1", securityRow({ assigned_to: "Marcos" }))
  const stale = workDeps(db, { tasksWhere: async () => [{ id: "s1", data: { ref: "TSK-20", title: "Reply to the vendor", assigned_to: "Marcos", status: "not_started" } }] })
  await assert.rejects(logSentEmail(stale, ME, mail("TSK-20", "18c2f0a9b7d1e3f9")), refusedWith("security-row"))
  assert.equal(row(db, "s1").status, "not_started")
  assert.equal(row(db, "s1").sent, undefined)
  assert.equal(ledgerOf(db, "connector-log-sent").length, 0)
})

test("update_task: completing is close_task's, and deferring a security row is refused, as for every row", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("s1", securityRow())
  const upd = (fields: Record<string, unknown>) => ({ ref: "TSK-20", skill_version: PUBLISHED, assistant: "chief-of-staff", ...fields }) as never
  await assert.rejects(updateConnectorTask(workDeps(db), ME, upd({ status: "completed" })), refusedWith("use-close-task"))
  await assert.rejects(updateConnectorTask(workDeps(db), ME, upd({ status: "deferred", note: "Later, after the audit." })), refusedWith("no-deferral"))
  await assert.rejects(updateConnectorTask(workDeps(db), ME, upd({ status: "blocked", note: "Later, after the audit." })), refusedWith("security-row"))
  assert.equal(row(db, "s1").status, "not_started")
})

async function askSetup(status = "not_started") {
  const db = new MemoryAgentDb()
  const turn = "ask-turn1"
  await createTask(db, newTask({ id: turn, property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:turn1" }, requestedBy: "founder", now: NOW }), "founder", NOW)
  db.col(TASKS_COLLECTION).set("security-SP-27", securityRow({ status }))
  db.col(TASKS_COLLECTION).set("task9", { title: "Deck for Riverwalk", status: "in_progress", assigned_to: "Barb", due_date: "2026-12-20" })
  return { db, turn }
}
const ask = (db: MemoryAgentDb, turn: string, n: number, taskId: string, patch: Record<string, unknown>, nowS = n) =>
  applyTaskEdit({ db, turnTaskId: turn, n, taskId, patch, by: "founder@example.test", byName: "Marcos", fullAdmin: true, actor: "founder", viewer: { founder: true }, now: at(nowS) })

test("Ask panel: a task edit never completes or defers an open security row, for anyone, the founder included; nothing is written", async () => {
  const { db, turn } = await askSetup()
  const before = row(db, "security-SP-27")
  for (const [status, says] of [["completed", /security-check row/], ["deferred", /There is no "deferred" status/]] as const) {
    await assert.rejects(ask(db, turn, 1, "security-SP-27", { status }), (e: unknown) => e instanceof AskRefused && says.test(e.message), status)
    // Mixed with another field: the whole edit is refused.
    await assert.rejects(ask(db, turn, 1, "security-SP-27", { status, due_date: "2026-12-30" }), AskRefused, status)
  }
  assert.deepEqual(row(db, "security-SP-27"), before)
  assert.equal([...db.col("crm_activities").keys()].length, 0, "no edit record")
  assert.equal(db.entries(turn).filter((e) => e.kind === "edit_applied").length, 0)
  // Other edits of the row, and an ordinary task's completion, go through as before.
  await ask(db, turn, 2, "security-SP-27", { status: "in_progress" })
  assert.equal(row(db, "security-SP-27").status, "in_progress")
  await ask(db, turn, 3, "task9", { status: "completed" })
  assert.equal(row(db, "task9").status, "completed")
})

test("Ask panel Undo: an undo that would close a security row again is refused, and the row stays open; other undos work", async () => {
  // The check completed the row; Ask reopens it (allowed), and its Undo would complete it again.
  const { db, turn } = await askSetup("completed")
  const reopen = await ask(db, turn, 1, "security-SP-27", { status: "in_progress" })
  await assert.rejects(
    undoTaskEdit({ db, activityId: reopen.activityId, by: "founder@example.test", founder: true, actor: "founder", now: at(5) }),
    (e: unknown) => e instanceof AskRefused && e.status === 403 && /would close a security-check row/.test(e.message),
  )
  assert.equal(row(db, "security-SP-27").status, "in_progress")
  assert.equal(db.get("crm_activities", `${reopen.activityId}-undo`), undefined)
  // An undo that closes nothing still works on the same row.
  const moved = await ask(db, turn, 2, "security-SP-27", { due_date: "2026-12-31" }, 6)
  await undoTaskEdit({ db, activityId: moved.activityId, by: "founder@example.test", founder: true, actor: "founder", now: at(7) })
  assert.equal(row(db, "security-SP-27").due_date, "2026-12-20")
})

test("undo_task_edit (the shared backstop): an undo that would close a security row is refused with the connector's code security-row", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("t1", { ref: "TSK-1", title: "Rotate a key", assigned_to: "Marcos", status: "completed" })
  const d = workDeps(db, { now: () => at(1) })
  const edit = await updateConnectorTask(d, ME, { ref: "TSK-1", skill_version: PUBLISHED, assistant: "chief-of-staff", status: "in_progress", note: "It came back." } as never)
  // The row is now a security row (as if the check had adopted it): putting the reopen back would close it.
  db.col("crm_tasks").set("t1", { ...row(db, "t1"), source: SECURITY_SOURCE })
  await assert.rejects(
    undoConnectorTaskEdit(workDeps(db, { now: () => at(2) }), ME, { edit_id: edit.edit_id, skill_version: PUBLISHED, assistant: "chief-of-staff" }),
    refusedWith("security-row"),
  )
  assert.equal(row(db, "t1").status, "in_progress")
})

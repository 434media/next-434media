/**
 * Mine on To do (founder, 2026-12-08: "Approve"; To do = one work area): every open task assigned to the viewer,
 * whoever opened it, each once, and never a second time beside a Polí, security or saved-draft row.
 * Run: tsx --test lib/__tests__/todo-mine.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assignedTaskRows, mineTaskRows } from "../core-model/waiting"
import { defaultAssigneeFilter, isAssignedTo } from "../task-default-filter"
import { plainServerError, responseError } from "../server-error"
import { HIDDEN_PERSON_LABEL } from "../next-owner"
import { OPEN_READ_LIMIT, OPEN_ROWS_CUT, WAITING_UNREAD, todoNotice } from "../task-rule"
import { stubModule } from "./helpers/stub-module"
import { memoryTasks, type TaskDoc } from "./helpers/tasks-collection"

const TODAY = "2026-12-08"
const POLI = { name: "Polí Example", email: "poli@example.test" }
const doc = (id: string, data: Record<string, unknown>, createdAt: string | null = "2026-12-01T10:00:00.000Z") => ({ id, data, createdAt })

test("a connector-opened task assigned to the viewer is Mine (the TSK-57 / TSK-62 gap)", () => {
  const rows = assignedTaskRows([doc("t57", { ref: "TSK-57", title: "Reply to the vendor", assigned_to: "Polí Example", source: "connector", status: "to_do" })], POLI, new Set(), TODAY)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ref, "TSK-57")
  assert.equal(rows[0].source, "connector")
})

test("any source counts: session, person, Polí; the match ignores case and outer spaces; the email matches too", () => {
  const rows = assignedTaskRows(
    [
      doc("a", { title: "A", assigned_to: "  polí example ", source: "session", status: "not_started" }),
      doc("b", { title: "B", assigned_to: "Polí Example", status: "in_progress" }),
      doc("c", { title: "C", assigned_to: "POLI@example.test", source: "poli", status: "to_do" }),
    ],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(rows.map((r) => r.id).sort(), ["a", "b", "c"])
})

test("someone else's task and a completed one are not Mine", () => {
  const rows = assignedTaskRows(
    [
      doc("x", { title: "X", assigned_to: "Someone Else", status: "to_do" }),
      doc("y", { title: "Y", assigned_to: "Polí Example", status: "completed" }),
    ],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(rows, [])
})

test("a viewer with no name and no email sees no task, not every unassigned one", () => {
  assert.deepEqual(assignedTaskRows([doc("u", { title: "U", assigned_to: "", status: "to_do" })], {}, new Set(), TODAY), [])
})

test("each task once, even when read twice", () => {
  const d = doc("t1", { title: "T", assigned_to: "Polí Example", status: "to_do" })
  assert.equal(assignedTaskRows([d, d], POLI, new Set(), TODAY).length, 1)
})

test("a task already shown as a Polí, security or saved-draft row is left out (one row, never two)", () => {
  const assigned = assignedTaskRows(
    [doc("p1", { title: "Who owns this?", assigned_to: "Polí Example", source: "poli", status: "to_do" }), doc("t2", { title: "T2", assigned_to: "Polí Example", status: "to_do" })],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(mineTaskRows(assigned, [{ id: "p1" }]).map((r) => r.id), ["t2"])
  assert.deepEqual(assignedTaskRows([doc("p1", { title: "P", assigned_to: "Polí Example", status: "to_do" })], POLI, new Set(["p1"]), TODAY), [])
})

test("overdue first, then by due date, then no due date oldest first; overdue is marked", () => {
  const rows = assignedTaskRows(
    [
      doc("none-new", { title: "n2", assigned_to: "Polí Example", status: "to_do" }, "2026-12-05T00:00:00.000Z"),
      doc("later", { title: "l", assigned_to: "Polí Example", status: "to_do", due_date: "2026-12-20" }),
      doc("none-old", { title: "n1", assigned_to: "Polí Example", status: "to_do" }, "2026-11-01T00:00:00.000Z"),
      doc("late", { title: "o", assigned_to: "Polí Example", status: "to_do", due_date: "2026-12-01T00:00:00.000Z" }),
      doc("today", { title: "t", assigned_to: "Polí Example", status: "to_do", due_date: "2026-12-08" }),
    ],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(rows.map((r) => r.id), ["late", "today", "later", "none-old", "none-new"])
  assert.deepEqual(rows.map((r) => r.overdue), [true, false, false, false, false])
  assert.equal(rows[0].dueDate, "2026-12-01")
})

test("the detail is the description's first non-empty line, capped", () => {
  const [row] = assignedTaskRows([doc("d", { title: "D", assigned_to: "Polí Example", status: "to_do", description: "\n  First line \nsecond" })], POLI, new Set(), TODAY)
  assert.equal(row.detail, "First line")
  const [long] = assignedTaskRows([doc("e", { title: "E", assigned_to: "Polí Example", status: "to_do", description: "x".repeat(500) })], POLI, new Set(), TODAY)
  assert.equal(long.detail.length, 200)
})

// The Next pill (To do hand-off fix; the founder's "Approve", 2026-12-14): each row carries who acts next in words,
// worked out on the server with the viewer's founder flag, or null when the row's owner does (no pill).
const STAMP = { set_by: "founder", set_at: "2026-12-14T18:00:00.000Z" }
const nextOf = (next_owner: unknown, viewer?: { founder?: boolean }) =>
  assignedTaskRows([doc("n", { title: "N", assigned_to: "Polí Example", status: "to_do", ...(next_owner === undefined ? {} : { next_owner }) })], POLI, new Set(), TODAY, viewer)[0].nextOwner

test("Next: an assistant shows by its label, never its id", () => {
  assert.equal(nextOf({ kind: "agent", agent: "build-coordinator", ...STAMP }), "Coordinator")
  assert.equal(nextOf({ kind: "agent", agent: "chief-of-staff", ...STAMP }), "Polí")
  assert.equal(nextOf({ kind: "agent", agent: "finance", ...STAMP }), "finance", "an id with no label shows as itself")
})

test("Next: someone outside 434 shows by name; a private Person's name only to the founder", () => {
  assert.equal(nextOf({ kind: "person", name: "Outside Example", ...STAMP }), "Outside Example")
  const hidden = { kind: "person", name: "Private Example", person_id: "p1", person_private: true, ...STAMP }
  assert.equal(nextOf(hidden), HIDDEN_PERSON_LABEL, "no viewer flag: hidden")
  assert.equal(nextOf(hidden, { founder: false }), HIDDEN_PERSON_LABEL)
  assert.equal(nextOf(hidden, { founder: true }), "Private Example")
})

test("Next: no next owner, or one that is malformed, is the owner: null, so no pill", () => {
  assert.equal(nextOf(undefined), null)
  assert.equal(nextOf({ kind: "owner", ...STAMP }), null)
  assert.equal(nextOf({ kind: "agent", agent: "build-coordinator" }), null, "unstamped")
  assert.equal(nextOf("Coordinator"), null)
})

test("a blocked task is an open row with its status, and so is one with any status but completed (TSK-184)", () => {
  const rows = assignedTaskRows(
    [doc("b", { title: "B", assigned_to: "Polí Example", status: "blocked" }), doc("d", { title: "D", assigned_to: "Polí Example", status: "deferred" }), doc("u", { title: "U", assigned_to: "Polí Example", status: "parked" })],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(rows.map((r) => [r.id, r.status]), [["b", "blocked"], ["d", "deferred"], ["u", "parked"]])
})

// All tasks on To do (follow-ups from the ADM-5/6 preview test; founder, 2026-12-08: "Build both"): the board starts
// on the viewer's own tasks only when they hold an open one, and a refused request shows the server's own reason.
const boardTasks = [
  { status: "to_do", assigned_to: "Founder" },
  { status: "in_progress", assigned_to: "Polí", secondary_assigned_to: ["Ana"] },
  { status: "completed", assigned_to: "CRM Only Tester" },
]

test("starts on the viewer's own tasks when they hold an open one", () => {
  assert.equal(defaultAssigneeFilter(boardTasks, "Founder"), "Founder")
  assert.equal(defaultAssigneeFilter(boardTasks, "Ana"), "Ana")
})

test("starts on everyone's tasks when the viewer has none open", () => {
  assert.equal(defaultAssigneeFilter(boardTasks, "CRM Only Tester"), "all")
  assert.equal(defaultAssigneeFilter(boardTasks, "Nobody"), "all")
  assert.equal(defaultAssigneeFilter(boardTasks, ""), "all")
  assert.equal(defaultAssigneeFilter(boardTasks, null), "all")
  assert.equal(defaultAssigneeFilter([], "Founder"), "all")
})

test("matches primary and secondary assignees exactly, as the board's filter does", () => {
  assert.ok(isAssignedTo({ assigned_to: "Founder" }, "Founder"))
  assert.ok(isAssignedTo({ secondary_assigned_to: "Ana" }, "Ana"))
  assert.ok(!isAssignedTo({ assigned_to: "founder" }, "Founder"))
})

test("the server's refusal reads as plain words", () => {
  assert.equal(plainServerError("Forbidden: you can delete only your own tasks", "x"), "You can delete only your own tasks.")
  assert.equal(plainServerError("Forbidden: you can reassign only your own tasks", "x"), "You can reassign only your own tasks.")
  assert.equal(plainServerError("Forbidden: full admin access required", "x"), "Only a full admin can do this.")
  assert.equal(plainServerError("Unauthorized", "x"), "Your session has ended. Sign in again.")
  assert.equal(plainServerError("Forbidden: Admin access required", "x"), "You don't have access to this.")
  assert.equal(plainServerError("Apollo rate limit hit.", "x"), "Apollo rate limit hit.")
  assert.equal(plainServerError(undefined, "Couldn't delete the task."), "Couldn't delete the task.")
  assert.equal(plainServerError("   ", "fallback"), "fallback")
})

test("a failed Response yields its reason, or the fallback when the body has none", async () => {
  const refused = new Response(JSON.stringify({ error: "Forbidden: you can delete only your own tasks" }), { status: 403 })
  assert.equal(await responseError(refused, "x"), "You can delete only your own tasks.")
  assert.equal(await responseError(new Response("<html>", { status: 500 }), "Couldn't save."), "Couldn't save.")
})

// ── The read (lib/core-model/mine-server.ts, TSK-188) ───────────────────────────────────────────────────────────────

let stored: TaskDoc[] = []
stubModule(require.resolve("../firebase-admin"), { __esModule: true, getDb: () => ({ collection: () => memoryTasks(() => stored) }) })
stubModule(require.resolve("../connector-434/permissions"), { __esModule: true, readRosterEntry: async () => ({ record: { name: POLI.name } }) })
stubModule(require.resolve("../firestore-crm"), { __esModule: true, isTaskMigrationCompleted: async () => true })

const mine = async () => (await import("../core-model/mine-server")).readAssignedTasks(POLI.email, new Date("2026-12-08T18:00:00.000Z"))
const task = (id: string, data: Record<string, unknown>): TaskDoc => ({ id, data: { title: id, assigned_to: POLI.name, created_at: "2026-12-01T10:00:00.000Z", ...data } })

test("Mine: every open task shows however many closed ones the person has, whatever its status, and nothing is said", async () => {
  stored = [
    ...Array.from({ length: OPEN_READ_LIMIT + 1 }, (_, i) => task(`a${i}`, { status: "completed" })),
    task("z1", { status: "not_started", due_date: "2026-12-07" }),
    task("z2", { status: "parked", due_date: "2026-12-08", assigned_to: POLI.email }),
    task("z3", { due_date: "2026-12-09" }),
    task("z4", { status: "not_started", assigned_to: "Someone Else" }),
  ]
  const r = await mine()
  assert.deepEqual(r.tasks.map((t) => t.id), ["z1", "z2", "z3"])
  assert.equal(r.assignee, POLI.name)
  assert.equal("notice" in r, false)
})

test("Mine: when more tasks are open than one read takes, the answer carries the notice To do shows", async () => {
  stored = Array.from({ length: OPEN_READ_LIMIT + 1 }, (_, i) => task(`o${i}`, { status: "not_started" }))
  const r = await mine()
  assert.equal(r.tasks.length, OPEN_READ_LIMIT)
  assert.equal(r.notice, OPEN_ROWS_CUT)
  assert.match(OPEN_ROWS_CUT, /2,000 open tasks and there are more/)
})

test("To do: when both of its reads fail, both are said; the same notice twice is said once", () => {
  assert.equal(todoNotice("Polí's rows could not be read.", "Your tasks could not be read."), "Polí's rows could not be read. Your tasks could not be read.")
  assert.equal(todoNotice(OPEN_ROWS_CUT, OPEN_ROWS_CUT), OPEN_ROWS_CUT)
  assert.equal(todoNotice(undefined, OPEN_ROWS_CUT), OPEN_ROWS_CUT)
  assert.equal(todoNotice(undefined, undefined), undefined)
  // The screen uses it, and a failed read of the drafts leaves a notice there, not only a message that fades.
  const screen = readFileSync(join(__dirname, "../../components/admin/people/PeopleWorkspace.tsx"), "utf8")
  assert.match(screen, /notice=\{todoNotice\(poliNotice, assignedNotice\)\}/)
  assert.match(screen, /setDrafts\(\[\]\)\n\s+setPoliNotice\(WAITING_UNREAD\)/)
  assert.match(WAITING_UNREAD, /could not be read just now/)
})

test("Today: the skill scout's line counts an open proposal however many closed ones there are", async () => {
  const scout = (id: string, status: string) => task(id, { source: "skill-scout", status, scout: { proposal: id, skill: "434-intake-qualification", codes: [] } })
  stored = [...Array.from({ length: 600 }, (_, i) => scout(`a${String(i).padStart(3, "0")}`, "completed")), scout("z-open", "not_started")]
  const { readScoutToday } = await import("../agent/scout-server")
  const line = await readScoutToday("2026-12-08T18:00:00.000Z", { mode: async () => "draft" })
  assert.match(String(line?.detail), /^1 proposal waiting/)
})

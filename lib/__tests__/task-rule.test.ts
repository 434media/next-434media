/**
 * TSK-184: the founder's To do rule, end to end. "ROWS ARE OPEN OR CLOSED, THEY HAVE AN OWNER, THEY HAVE A DATE, THEY
 * HAVE A STATUS, PERIOD!" (2026-12-28). The four parts, each through the real code on an in-memory Firestore: nothing
 * takes a deferral, only `completed` is closed, a new row has a date no save can empty, and a row saved without an owner
 * is the founder's. The connector, Slack, Polí, the scout, the security check and the pilot are also pinned in their own
 * suites. Offline; every person and address is invented.
 *
 * Run: tsx --test lib/__tests__/task-rule.test.ts
 */
import { after, afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { newTask } from "../agent/ledger"
import { createTask } from "../agent/ledger-server"
import { routeTask } from "../agent/poli"
import { isOpenRow } from "../agent/scout"
import { TASKS_COLLECTION, TASK_STATUSES, AskRefused, applyTaskEdit, checkTaskPatch, undoTaskEdit } from "../ask/edits"
import { TASK_TOOLS, WORK_TOOLS, WORK_TOOLS_AT_FLOOR } from "../connector-434/tools"
import { UPDATE_STATUSES, openTaskRows } from "../connector-434/work"
import { choiceOwner } from "../content-pipeline/run"
import { assignedTaskRows } from "../core-model/waiting"
import { defaultAssigneeFilter } from "../task-default-filter"
import {
  DATE_EMPTIED, DATE_INVALID, DATE_MISSING, NO_DEFERRAL, OWNER_EMPTIED, OWNER_MISSING, STATUS_EMPTIED,
  hasDueDate, hasOwner, isOpenTask, isRealDay, newTaskProblem, nextBusinessDay, savedTaskProblem,
} from "../task-rule"
import { MemoryAgentDb } from "./helpers/agent-db"
import { installMemoryFirestore } from "./helpers/memory-firestore"

const load = createRequire(__filename)
const ROOT = join(__dirname, "../..")
const FOUNDER = { name: "Invented Founder", email: "founder@example.test" }
const STAFF = { name: "Quill Harrow", email: "quill@example.test" }

const store = installMemoryFirestore(load)
/** The unified store with a roster; `founder: false` leaves his record out, so his name cannot be read. */
function crm(opts: { founder?: boolean } = {}) {
  const db = store.reset()
  db.docs.set("crm_meta/task_migration", { completed: true })
  db.docs.set("crm_team_members/m1", { ...STAFF, isActive: true })
  if (opts.founder !== false) db.docs.set("crm_team_members/m0", { ...FOUNDER, isActive: true })
  return db
}

function mockModule(path: string, exports: unknown) {
  const filename = load.resolve(path)
  load.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule
}
mockModule("../auth", {
  ...load("../auth"),
  getSession: async () => ({ email: STAFF.email, name: STAFF.name, role: "crm_super_admin", emailVerified: true }),
  isAuthorizedAdmin: () => true,
  hasFullAdmin: async () => true,
  requireAdmin: async () => ({ session: { email: STAFF.email, name: STAFF.name } }),
})
const founderEmail = process.env.ADMIN_FOUNDER_EMAIL
process.env.ADMIN_FOUNDER_EMAIL = FOUNDER.email
after(() => {
  if (founderEmail === undefined) delete process.env.ADMIN_FOUNDER_EMAIL
  else process.env.ADMIN_FOUNDER_EMAIL = founderEmail
})

type Handler = (req: Request) => Promise<Response>
const tasksRoute = load("../../app/api/admin/crm/tasks/route") as { POST: Handler; PUT: Handler }
const cohortRoute = load("../../app/api/admin/crm/cohort-tasks/route") as { POST: Handler; PATCH: Handler }
async function call(handler: Handler, method: string, body: unknown) {
  const { error } = console
  console.error = () => undefined
  try {
    const res = await handler(new Request("http://localhost/x", { method, body: JSON.stringify(body) }))
    return { status: res.status, body: (await res.json()) as { error?: string; id?: string } }
  } finally {
    console.error = error
  }
}
const create = (body: Record<string, unknown>) => call(tasksRoute.POST, "POST", { title: "Call the venue", ...body })
const save = (body: Record<string, unknown>) => call(tasksRoute.PUT, "PUT", { id: "t1", ...body })
const ROW = { ref: "TSK-1", title: "Call the venue", assigned_to: STAFF.name, status: "in_progress", due_date: "2026-12-30" }

// ── The rule itself ─────────────────────────────────────────────────────────────────────────────────────────────────

test("the rule: only completed is closed, whatever else a status says", () => {
  assert.equal(isOpenTask("completed"), false)
  for (const s of ["not_started", "in_progress", "to_do", "ready_for_review", "blocked", "deferred", "parked", "Completed ", "", null, undefined, 7]) {
    assert.equal(isOpenTask(s), true, JSON.stringify(s))
  }
})

test("the rule: a date is a real day; an owner is a name, and Unassigned is not one", () => {
  for (const d of ["2026-12-30", "2026-12-30T00:00:00.000Z"]) assert.equal(hasDueDate(d), true, d)
  for (const d of ["", " ", "2026-02-30", "Friday", "12/30/2026", "2026-12-30 noon", null, undefined, 20261230]) assert.equal(hasDueDate(d), false, String(d))
  assert.equal(isRealDay("2026-12-30T00:00:00.000Z"), false)
  assert.equal(hasOwner("Quill Harrow"), true)
  for (const o of ["", "  ", "Unassigned", " unassigned ", null, undefined, {}]) assert.equal(hasOwner(o), false, JSON.stringify(o))
})

test("the rule: what a new row and a save are refused for; a save is judged only on what it carries", () => {
  assert.equal(newTaskProblem({ due_date: "2026-12-30" }), null)
  assert.equal(newTaskProblem({}), DATE_MISSING)
  assert.equal(newTaskProblem({ due_date: "soon" }), DATE_INVALID)
  assert.equal(newTaskProblem({ due_date: "2026-12-30", status: "Deferred" }), NO_DEFERRAL)
  assert.equal(savedTaskProblem({}), null)
  assert.equal(savedTaskProblem({ status: "blocked", due_date: "2026-12-30", assigned_to: STAFF.name }), null)
  for (const [fields, problem] of [
    [{ status: "deferred" }, NO_DEFERRAL], [{ status: null }, STATUS_EMPTIED], [{ due_date: "" }, DATE_EMPTIED], [{ due_date: null }, DATE_EMPTIED],
    [{ due_date: "soon" }, DATE_INVALID], [{ assigned_to: "" }, OWNER_EMPTIED], [{ assigned_to: null }, OWNER_EMPTIED], [{ assigned_to: "Unassigned" }, OWNER_EMPTIED],
  ] as const) assert.equal(savedTaskProblem(fields), problem, JSON.stringify(fields))
  // The deferral's refusal says what to do instead.
  assert.match(NO_DEFERRAL, /Keep the task open and set its due date to the day it comes back/)
})

test("the rule: the next business day is Central's, skips the weekend, and a clock change does not move it", () => {
  for (const [now, due, why] of [
    ["2026-12-29T15:00:00.000Z", "2026-12-30", "a Tuesday"],
    ["2026-12-04T15:00:00.000Z", "2026-12-07", "a Friday: Monday"],
    ["2026-12-05T15:00:00.000Z", "2026-12-07", "a Saturday: Monday"],
    ["2026-12-06T15:00:00.000Z", "2026-12-07", "a Sunday: Monday"],
    // 11 PM Central is already the next day in UTC.
    ["2026-12-30T05:00:00.000Z", "2026-12-30", "Tuesday 11 PM: Wednesday, not Thursday"],
    ["2026-12-05T05:00:00.000Z", "2026-12-07", "Friday 11 PM: Monday"],
    ["2026-12-07T05:00:00.000Z", "2026-12-07", "Sunday 11 PM: Monday, not Tuesday"],
    // Clocks go forward on Sunday 2026-03-08 and back on Sunday 2026-11-01, each at 2 AM Central.
    ["2026-03-08T05:30:00.000Z", "2026-03-09", "11:30 PM on the Saturday before they go forward"],
    ["2026-03-08T08:30:00.000Z", "2026-03-09", "3:30 AM, just after"],
    ["2026-03-09T05:30:00.000Z", "2026-03-10", "12:30 AM on the Monday after: already Monday in summer time"],
    ["2026-11-01T06:30:00.000Z", "2026-11-02", "1:30 AM, before they go back"],
    ["2026-11-01T07:30:00.000Z", "2026-11-02", "1:30 AM again, after"],
    ["2026-11-02T05:30:00.000Z", "2026-11-02", "11:30 PM on that Sunday: still Sunday in winter time"],
    // No holiday list.
    ["2026-12-31T15:00:00.000Z", "2027-01-01", "New Year's Day is a Friday"],
  ] as const) assert.equal(nextBusinessDay(now), due, why)
  assert.equal(nextBusinessDay(new Date("2026-12-29T15:00:00.000Z")), "2026-12-30")
  assert.throws(() => nextBusinessDay("not a time"), RangeError)
})

// ── 1. "deferred" is gone ───────────────────────────────────────────────────────────────────────────────────────────

test("1. no file offers or stores a deferral: the word as a value is only where it is refused, or means something else", () => {
  const files = execFileSync("git", ["ls-files", "app", "components", "hooks", "lib", "types"], { cwd: ROOT, encoding: "utf8" })
    .split("\n").filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__"))
  assert.ok(files.length > 500, "the source was listed")
  const ALLOWED: Record<string, string> = {
    "lib/task-rule.ts": "the refusal",
    "app/api/admin/crm/cohort-tasks/route.ts": "the cohort board's refusal",
    "lib/pilot-migration.ts": "the pilot's own store, where it meant cancelled",
    "lib/firestore-crm.ts": "reading old spellings in the per-person collections",
  }
  const holding = files.filter((f) => /["'>]deferred["'<]/i.test(readFileSync(join(ROOT, f), "utf8")))
  assert.deepEqual(holding.sort(), Object.keys(ALLOWED).sort())
})

test("1. no tool offers it: the connector's and Ask's statuses, and what each tool says", () => {
  assert.ok(!(UPDATE_STATUSES as readonly string[]).includes("deferred"))
  assert.ok(!(TASK_STATUSES as readonly string[]).includes("deferred"))
  const texts = [...WORK_TOOLS, ...TASK_TOOLS].map((t) => t.description).concat(Object.values(WORK_TOOLS_AT_FLOOR))
  for (const t of texts) assert.doesNotMatch(t, /(or|to) defer(red)?\b/i, t.slice(0, 80))
  const update = TASK_TOOLS.find((t) => t.name === "update_task")!.description
  assert.match(update, /there is no deferral, so to put a task off keep it open and set due_date to the day it comes back/)
  // The brief of Chief of Staff 1.12.0 still reads the number, so the tool still explains it: always 0.
  assert.match(WORK_TOOLS_AT_FLOOR.my_open_tasks, /deferred, which is always 0/)
})

test("1. the task route refuses a deferral on a new row and on a save, and writes nothing", async () => {
  const db = crm()
  db.docs.set("crm_tasks/t1", ROW)
  for (const r of [await create({ due_date: "2026-12-30", status: "deferred" }), await save({ status: "deferred" }), await save({ status: "Deferred", due_date: "2027-01-10" })]) {
    assert.deepEqual([r.status, r.body.error], [400, NO_DEFERRAL])
  }
  assert.equal(db.writes, 0)
})

test("1. the cohort board refuses one in its own words, and is asked for neither an owner nor a date", async () => {
  const db = crm()
  db.docs.set("crm_cohort_tasks/c1", { cohortId: "co1", squad: "build", title: "Demo", status: "blocked" })
  const made = await call(cohortRoute.POST, "POST", { cohortId: "co1", squad: "build", title: "Another", status: "deferred" })
  const moved = await call(cohortRoute.PATCH, "PATCH", { id: "c1", status: "deferred" })
  for (const r of [made, moved]) {
    assert.equal(r.status, 400)
    assert.match(String(r.body.error), /There is no "deferred" status\. Keep the task open/)
    assert.doesNotMatch(String(r.body.error), /date/, "the board has no date to give")
  }
  assert.equal(db.writes, 0)
  assert.equal((await call(cohortRoute.POST, "POST", { cohortId: "co1", squad: "build", title: "Another" })).status, 200)
  assert.equal((await call(cohortRoute.PATCH, "PATCH", { id: "c1", status: "in_progress" })).status, 200)
})

// ── 2. Only a completed row is closed ───────────────────────────────────────────────────────────────────────────────

test("2. every list reads the same rows as open: an unknown status, an old deferral and an archived row are all listed", () => {
  const docs = [
    { id: "a", data: { ...ROW, ref: "TSK-1", status: "parked" } },
    { id: "b", data: { ...ROW, ref: "TSK-2", status: "deferred" } },
    // Archiving a row does not close it: it is listed until it is completed, as before this change.
    { id: "c", data: { ...ROW, ref: "TSK-3", status: "not_started", is_archived: true } },
    { id: "d", data: { ...ROW, ref: "TSK-4", status: "completed" } },
    { id: "e", data: { ...ROW, ref: "TSK-5", status: "completed", is_archived: true } },
  ]
  assert.deepEqual(openTaskRows(docs, STAFF.name).map((r) => r.id), ["a", "b", "c"], "the connector's my_open_tasks")
  assert.deepEqual(assignedTaskRows(docs, STAFF, new Set(), "2026-12-28").map((r) => r.id), ["a", "b", "c"], "To do")
  for (const { data } of docs) {
    const open = data.status !== "completed"
    assert.equal(isOpenRow({ status: data.status }), open, "the skill scout")
    assert.equal(routeTask({ id: "x", status: data.status, assigned_to: "", due_date: "2026-12-30" }, "2026-12-28T12:00:00.000Z") !== null, open, "Polí's pass")
    assert.equal(defaultAssigneeFilter([data], STAFF.name), open ? STAFF.name : "all", "the Tasks page")
  }
})

// ── 3. A date, always ───────────────────────────────────────────────────────────────────────────────────────────────

test("3. the task route refuses a new row without a date, naming it, and a save that empties one; nothing is written", async () => {
  const db = crm()
  db.docs.set("crm_tasks/t1", ROW)
  for (const body of [{}, { due_date: "" }, { due_date: null }]) {
    const r = await create({ assigned_to: STAFF.name, ...body })
    assert.deepEqual([r.status, r.body.error], [400, DATE_MISSING], JSON.stringify(body))
  }
  assert.equal((await create({ due_date: "2026-02-30" })).body.error, DATE_INVALID)
  for (const due_date of ["", null]) assert.deepEqual((await save({ due_date })).body.error, DATE_EMPTIED)
  assert.equal((await save({ due_date: "soon" })).body.error, DATE_INVALID)
  assert.equal(db.writes, 0)
  // A new date saves, and so does a save that does not touch the date.
  assert.equal((await save({ due_date: "2027-01-10" })).status, 200)
  assert.equal((await save({ status: "blocked" })).status, 200)
  assert.deepEqual([db.docs.get("crm_tasks/t1")!.due_date, db.docs.get("crm_tasks/t1")!.status], ["2027-01-10", "blocked"])
})

test("3 and 4. the store itself refuses a row without a date or an owner, whichever code asks", async () => {
  const db = crm()
  const { createUnifiedTask } = load("../firestore-crm") as typeof import("../firestore-crm")
  const row = (over: Record<string, unknown>) => ({ title: "From code", assigned_to: STAFF.name, status: "not_started", priority: "medium", due_date: "2026-12-30", ...over }) as Parameters<typeof createUnifiedTask>[0]
  await assert.rejects(createUnifiedTask(row({ due_date: undefined })), new RegExp(DATE_MISSING.slice(0, 24)))
  await assert.rejects(createUnifiedTask(row({ status: "deferred" })), /There is no "deferred" status/)
  for (const assigned_to of ["", "Unassigned"]) await assert.rejects(createUnifiedTask(row({ assigned_to })), new RegExp(OWNER_MISSING.slice(0, 20)))
  assert.equal(db.writes, 0)
  const made = await createUnifiedTask(row({}))
  assert.equal(db.docs.get(`crm_tasks/${made.id}`)!.due_date, "2026-12-30")
})

// ── 4. An owner, always ─────────────────────────────────────────────────────────────────────────────────────────────

test("4. a row saved without an owner is the founder's, by the roster entry his sign-in address names", async () => {
  for (const body of [{}, { assigned_to: "" }, { assigned_to: "Unassigned" }]) {
    const db = crm()
    const r = await create({ due_date: "2026-12-30", ...body })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    const row = db.docs.get(`crm_tasks/${r.body.id}`)!
    assert.equal(row.assigned_to, FOUNDER.name)
    assert.equal(row.created_by, STAFF.name, "whoever opened it can still see and change it")
  }
  // His roster name changes, and so does the row's: no name is typed in the code.
  const db = crm()
  db.docs.set("crm_team_members/m0", { ...FOUNDER, name: "Renamed Founder", isActive: true })
  const renamed = await create({ due_date: "2026-12-30" })
  assert.equal(db.docs.get(`crm_tasks/${renamed.body.id}`)!.assigned_to, "Renamed Founder")
  // A named owner is kept.
  const named = await create({ due_date: "2026-12-30", assigned_to: STAFF.name })
  assert.equal(db.docs.get(`crm_tasks/${named.body.id}`)!.assigned_to, STAFF.name)
})

test("4. when the founder's name cannot be read the create is refused, never saved without an owner", async () => {
  const db = crm({ founder: false })
  const r = await create({ due_date: "2026-12-30" })
  assert.deepEqual([r.status, r.body.error], [400, OWNER_MISSING])
  assert.equal(db.writes, 0)
})

test("4. a save cannot empty the owner; giving the row to someone else still works", async () => {
  const db = crm()
  db.docs.set("crm_tasks/t1", ROW)
  for (const assigned_to of ["", null, "Unassigned"]) {
    const r = await save({ assigned_to })
    assert.deepEqual([r.status, r.body.error], [400, OWNER_EMPTIED], String(assigned_to))
  }
  assert.equal(db.writes, 0)
  assert.equal((await save({ assigned_to: "Robin Vale" })).status, 200)
  assert.equal(db.docs.get("crm_tasks/t1")!.assigned_to, "Robin Vale")
})

test("4. the content pipeline's ICYMI choice: the requester's, or the founder's when their session has no name", async () => {
  const founder = async () => FOUNDER.name
  assert.equal(await choiceOwner(" Quill Harrow ", founder), STAFF.name)
  assert.equal(await choiceOwner("", founder), FOUNDER.name)
  assert.equal(await choiceOwner("", async () => { throw new Error("roster down") }), "")
})

// ── Ask: edits and Undo ─────────────────────────────────────────────────────────────────────────────────────────────

const NOW = "2026-12-28T15:00:00.000Z"
const at = (s: number) => new Date(Date.parse(NOW) + s * 1000).toISOString()
async function askSetup(row: Record<string, unknown>) {
  const db = new MemoryAgentDb()
  const turn = "ask-turn1"
  await createTask(db, newTask({ id: turn, property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:turn1" }, requestedBy: "founder", now: NOW }), "founder", NOW)
  db.col(TASKS_COLLECTION).set("t1", { ...row })
  const edit = (n: number, patch: Record<string, unknown>) =>
    applyTaskEdit({ db, turnTaskId: turn, n, taskId: "t1", patch, by: FOUNDER.email, byName: FOUNDER.name, fullAdmin: true, actor: "founder", viewer: { founder: true }, now: at(n) })
  const undo = (activityId: string) => undoTaskEdit({ db, activityId, by: FOUNDER.email, founder: true, actor: "founder", now: at(60) })
  return { db, edit, undo, stored: () => db.get<Record<string, unknown>>(TASKS_COLLECTION, "t1")! }
}

test("1, 3 and 4. Ask's task edit takes no deferral and empties neither the date nor the owner", async () => {
  const { edit, stored } = await askSetup(ROW)
  for (const [patch, says] of [[{ status: "deferred" }, NO_DEFERRAL], [{ due_date: "" }, DATE_EMPTIED], [{ assigned_to: " " }, OWNER_EMPTIED], [{ assigned_to: "Unassigned" }, OWNER_EMPTIED]] as const) {
    await assert.rejects(edit(1, patch), (e: unknown) => e instanceof AskRefused && e.message === says, JSON.stringify(patch))
  }
  assert.deepEqual(stored(), ROW)
  assert.throws(() => checkTaskPatch({ due_date: "2026-02-30" }), AskRefused)
})

test("1, 3 and 4. an Undo is a save too: it never leaves a row without its date or owner, nor brings a deferral back", async () => {
  // An old row, from before the rule: the edit gives it what it lacked, and its Undo would take that away again.
  for (const [row, patch, says] of [
    [{ ...ROW, due_date: undefined }, { due_date: "2026-12-30" }, DATE_EMPTIED],
    [{ ...ROW, assigned_to: "Unassigned" }, { assigned_to: STAFF.name }, OWNER_EMPTIED],
    [{ ...ROW, status: "deferred" }, { status: "in_progress" }, NO_DEFERRAL],
  ] as const) {
    const { edit, undo, stored } = await askSetup(row)
    const done = await edit(1, patch)
    const kept = stored()
    await assert.rejects(undo(done.activityId), (e: unknown) => e instanceof AskRefused && e.status === 409 && e.message.includes(says), says)
    assert.deepEqual(stored(), kept)
  }
  const { edit, undo, stored } = await askSetup(ROW)
  await undo((await edit(1, { due_date: "2027-01-10" })).activityId)
  assert.equal(stored().due_date, ROW.due_date, "an ordinary Undo works as before")
})

// ── The drawer ──────────────────────────────────────────────────────────────────────────────────────────────────────

const { JSDOM } = load("jsdom")
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/admin/todo" })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
if (!("navigator" in globalThis)) Object.assign(globalThis, { navigator: dom.window.navigator }) // Node 20
const { act, createElement } = load("react") as typeof import("react")
const { createRoot } = load("react-dom/client") as typeof import("react-dom/client")
const { useTaskHandlers, taskFormFromTask, EMPTY_TASK_FORM } = load("../../hooks/useTaskHandlers") as typeof import("../../hooks/useTaskHandlers")
const originalFetch = globalThis.fetch
let root: ReturnType<typeof createRoot> | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  globalThis.fetch = originalFetch
})
after(() => dom.window.close())

/** The drawer's handlers as a page mounts them: what a save sends, what it says, and what New task opens with. */
async function drawer(task: Record<string, unknown>, form: object, over: Record<string, unknown> = {}) {
  const sent: string[] = [], said: { message: string; type: string }[] = [], opened: { assigned_to: string }[] = []
  let closed = 0
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (init?.method) sent.push(`${init.method} ${String(input)}`)
    return new Response(JSON.stringify({ success: true, id: "new" }))
  }) as typeof fetch
  let api!: ReturnType<typeof useTaskHandlers>
  const nothing = () => undefined
  const props = {
    tasks: [], selectedTask: task, taskForm: form, taskAttachments: [], showTaskModal: true, currentUser: STAFF, teamMembersMap: {}, newLink: "", newComment: "",
    assigneeFilter: "all", loadTasks: async () => undefined, taskOpenedFromLinkedPanel: false, currentOpportunityForLinked: null, setTasks: nothing, setSelectedTask: nothing,
    setTaskForm: (f: { assigned_to: string }) => opened.push(f), setTaskAttachments: nothing, setShowTaskModal: (v: boolean) => { if (!v) closed++ },
    setToast: (t: (typeof said)[number]) => said.push(t), setNewLink: nothing, setNewComment: nothing, setTaskOpenedFromLinkedPanel: nothing, setLinkedTasks: nothing,
    setShowLinkedTasksPanel: nothing, ...over,
  } as unknown as Parameters<typeof useTaskHandlers>[0]
  const Page = () => { api = useTaskHandlers(props); return null }
  root = createRoot(document.createElement("div"))
  await act(async () => root!.render(createElement(Page)))
  await act(async () => { await api.handleSaveTask() })
  await act(async () => { api.handleAddTask() })
  return { sent, said, opened, closed }
}

test("3 and 4. the drawer stops a new task with no date and a save that empties the date or the owner, says which, and stays open", async () => {
  const task = { id: "t1", ...ROW, priority: "medium", comments: [] }
  const loaded = taskFormFromTask(task as never)
  for (const [t, form, says] of [
    [{ id: "", title: "", comments: [] }, { ...EMPTY_TASK_FORM, title: "Call the venue", assigned_to: STAFF.name }, DATE_MISSING],
    [task, { ...loaded, due_date: "" }, DATE_EMPTIED],
    [task, { ...loaded, assigned_to: "" }, OWNER_EMPTIED],
  ] as const) {
    const r = await drawer(t, form)
    assert.deepEqual(r.sent, [], says)
    assert.deepEqual(r.said, [{ message: says, type: "error" }])
    assert.equal(r.closed, 0, "what was typed is still there")
    await act(async () => root?.unmount())
    root = undefined
  }
  const ok = await drawer({ id: "", title: "", comments: [] }, { ...EMPTY_TASK_FORM, title: "Call the venue", assigned_to: STAFF.name, due_date: "2026-12-30" })
  assert.deepEqual(ok.sent, ["POST /api/admin/crm/tasks"])
})

test("4. New task opens with the person signed in as its owner, never the filter's word all", async () => {
  const task = { id: "", title: "", comments: [] }
  assert.equal((await drawer(task, EMPTY_TASK_FORM)).opened[0].assigned_to, STAFF.name)
  assert.equal((await drawer(task, EMPTY_TASK_FORM, { currentUser: null })).opened[0].assigned_to, "")
  assert.equal((await drawer(task, EMPTY_TASK_FORM, { currentUser: null, assigneeFilter: "Robin Vale" })).opened[0].assigned_to, "Robin Vale")
})

test("1, 3 and 4. the drawers offer no deferral, the task drawer offers no Unassigned and marks its date as required", () => {
  const source = (f: string) => readFileSync(join(ROOT, "components/crm", f), "utf8")
  const task = source("TaskDetailDrawer.tsx")
  assert.doesNotMatch(task, /deferred/i)
  assert.doesNotMatch(task, /label: "Unassigned"/)
  assert.match(task, />Due Date \*<\/label>/)
  // The cohort board keeps its own Unassigned: it is not part of the owner rule.
  assert.match(source("CohortTaskDrawer.tsx"), /label: "Unassigned"/)
  assert.doesNotMatch(source("CohortTaskDrawer.tsx"), /"deferred"/)
})

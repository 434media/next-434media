/**
 * Offline. The founder's To do rows are his alone (TSK-113; founder, 2026-12-14: "make sure that only I am able to see
 * my tasks and not anyone with access to the MCP/CRM that ask to see open tasks"). Which rows are his; that staff find
 * none of them in Ask by words or by reference; that the founder still sees them all; that a named next owner sees that
 * row and no other; and that the admin task route answers staff's reads and writes on his rows as not found. Then the
 * founder's ruling of 2026-12-15, that a teammate who created a row of his keeps it: they see, edit, note, complete,
 * reopen, reassign and delete it in the route and in Ask; another teammate does not; a Polí or security row never reaches
 * them, whatever it names as its creator; a row with no creator stays his. The connector's and Slack's refusals are in
 * connector-434.test.ts and poli-slack.test.ts, the dashboard's in opportunity-save-navigation.test.ts. Every name and
 * address here is invented.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { FounderRowsUnknown, createdHisRow, creatorStamp, founderRowKeys, isFounderRow, isRowCreator, maySeeTask, rowCreatorKey, visibleTasks, type TaskViewer } from "../founder-rows"
import { taskByRefFor, tasksMatching } from "../ask/task-find"
import { AskRefused, TASKS_COLLECTION, applyTaskEdit } from "../ask/edits"
import { newTask } from "../agent/ledger"
import { createTask } from "../agent/ledger-server"
import { MemoryAgentDb } from "./helpers/agent-db"

const load = createRequire(__filename)

const KEYS = founderRowKeys(["founder@example.test"], ["Invented Founder"])
const FOUNDER: TaskViewer = { founder: true }
const STAFF: TaskViewer = { founder: false, name: "Staff Person", keys: KEYS }
const ADMIN: TaskViewer = { founder: false, name: "Admin Person", keys: KEYS }
const OUTSIDER_NOW_STAFF: TaskViewer = { founder: false, name: "Lee Example", keys: KEYS }

const HIS = { id: "his", ref: "TSK-1", title: "Renew the lease", assigned_to: "Invented Founder", status: "not_started" }
const HIS_BY_EMAIL = { id: "his-email", ref: "TSK-2", title: "Lease notes", assigned_to: "FOUNDER@example.test", status: "not_started" }
const POLI = { id: "poli", ref: "TSK-3", title: "Lease follow-up from Polí", source: "poli", status: "not_started" }
const SECURITY = { id: "sec", ref: "TSK-4", title: "Rotate a key", source: "security-check", assigned_to: "Staff Person", status: "not_started" }
const NAMED = { id: "named", ref: "TSK-5", title: "Lease signature", assigned_to: "Invented Founder", status: "in_progress", next_owner: { kind: "person", name: "Lee Example", set_by: "founder", set_at: "2026-12-14T18:00:00.000Z" } }
const THEIRS = { id: "theirs", ref: "TSK-6", title: "Lease for the studio", assigned_to: "Staff Person", status: "not_started" }
const ALL = [HIS, HIS_BY_EMAIL, POLI, SECURITY, NAMED, THEIRS]

test("his rows: assigned to him by roster name or address (any case), and every Polí or security row whatever its assignee", () => {
  assert.ok(isFounderRow(HIS, KEYS))
  assert.ok(isFounderRow(HIS_BY_EMAIL, KEYS))
  assert.ok(isFounderRow(POLI, KEYS))
  assert.ok(isFounderRow(SECURITY, KEYS), "a security row assigned to staff is still his")
  assert.ok(isFounderRow({ assigned_to: "  invented   founder " }, KEYS))
  assert.ok(!isFounderRow(THEIRS, KEYS))
  assert.ok(!isFounderRow({ title: "No assignee" }, KEYS))
  // No founder address: his rows cannot be told apart, so the keys are refused rather than empty.
  assert.throws(() => founderRowKeys([], ["Invented Founder"]), FounderRowsUnknown)
})

test("the founder still sees every row, his own included", () => {
  assert.deepEqual(visibleTasks(ALL, FOUNDER).map((t) => t.id), ALL.map((t) => t.id))
  assert.ok(ALL.every((t) => maySeeTask(t, FOUNDER)))
})

test("staff, admins included, see none of his rows; a named next owner sees that row and no other", () => {
  assert.deepEqual(visibleTasks(ALL, STAFF).map((t) => t.id), ["theirs"])
  assert.deepEqual(visibleTasks(ALL, ADMIN).map((t) => t.id), ["theirs"])
  assert.deepEqual(visibleTasks(ALL, OUTSIDER_NOW_STAFF).map((t) => t.id), ["named", "theirs"])
  // The name must match the person next owner; an agent next owner names no one.
  assert.ok(!maySeeTask({ ...NAMED, next_owner: { kind: "agent", agent: "build-coordinator", set_by: "founder", set_at: "x" } }, OUTSIDER_NOW_STAFF))
  assert.ok(!maySeeTask(NAMED, { ...OUTSIDER_NOW_STAFF, name: null }))
})

test("Ask: staff cannot find his rows by words or by reference; the founder can", () => {
  assert.deepEqual(tasksMatching(ALL, "lease", STAFF, 10).tasks.map((t) => t.id), ["theirs"])
  assert.deepEqual(tasksMatching(ALL, "invented founder", STAFF, 10), { tasks: [] }, "searching by his name finds nothing")
  assert.deepEqual(tasksMatching(ALL, "lease", FOUNDER, 10).tasks.map((t) => t.id), ["his", "his-email", "poli", "named", "theirs"])
  assert.equal(taskByRefFor(HIS, STAFF), null)
  assert.equal(taskByRefFor(POLI, ADMIN), null)
  assert.equal(taskByRefFor(HIS, FOUNDER)?.id, "his")
  assert.equal(taskByRefFor(NAMED, OUTSIDER_NOW_STAFF)?.id, "named")
  assert.equal(taskByRefFor(THEIRS, STAFF)?.id, "theirs")
})

test("Ask: open tasks come before closed ones, and any that did not fit are counted, from this person's rows only (TSK-188)", () => {
  const closed = Array.from({ length: 12 }, (_, i) => ({ ...THEIRS, id: `a${i}`, status: "completed" }))
  const one = tasksMatching([...closed, THEIRS, { ...THEIRS, id: "odd", status: "parked" }], "lease", STAFF, 10)
  assert.deepEqual(one.tasks.slice(0, 3).map((t) => t.id), ["theirs", "odd", "a0"])
  assert.equal(one.tasks.length, 10)
  assert.equal(one.tasks_note, undefined, "only closed ones were left out")
  const open = Array.from({ length: 13 }, (_, i) => ({ ...THEIRS, id: `o${i}` }))
  assert.match(String(tasksMatching([...ALL, ...open], "lease", STAFF, 10).tasks_note), /^4 more open tasks match and are not listed here/)
})

// ── The admin task route ──────────────────────────────────────────────────────────────────────────────────────────

function mockModule(path: string, exports: unknown) {
  const filename = load.resolve(path)
  load.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule
}

/**
 * The route with its stores replaced: the tasks above (or `rows`), and every write recorded rather than made. The
 * session's name is the viewer's unless `sessionName` gives the one a sign-in provider holds; the create's stamp is
 * `stamp`.
 */
function taskRoute(viewer: TaskViewer, opts: { fullAdmin?: boolean; rows?: Record<string, unknown>[]; sessionName?: string; stamp?: string } = {}) {
  const writes: string[] = []
  const rows: Record<string, unknown>[] = opts.rows ?? ALL
  const byId = (id: string) => rows.find((t) => t.id === id) ?? null
  mockModule("../../lib/auth", {
    getSession: async () => ({
      email: viewer.founder ? "founder@example.test" : viewer.email ?? "staff@example.test",
      name: opts.sessionName ?? (viewer.founder ? "Invented Founder" : viewer.name ?? "Staff Person"),
      role: "crm_super_admin",
      emailVerified: true,
    }),
    isAuthorizedAdmin: () => true,
    hasFullAdmin: async () => opts.fullAdmin === true,
  })
  mockModule("../../lib/founder-rows-server", { taskViewerOf: async () => viewer, creatorStampOf: async () => opts.stamp ?? "Staff Person" })
  mockModule("../../lib/core-model/route-helpers", { viewerOf: async () => ({ founder: viewer.founder }) })
  // No roster name: what the creator rule allows, it allows by itself.
  mockModule("../../lib/firestore-team-members", { recordOwnerOf: async (s: { email: string }) => ({ email: s.email, rosterName: null }) })
  mockModule("../../lib/next-owner-server", { resolveNextOwner: async () => null })
  mockModule("../../lib/firestore-crm", {
    isTaskMigrationCompleted: async () => true,
    getUnifiedTasks: async () => rows,
    getUnifiedTaskById: async (id: string) => byId(id),
    changeUnifiedTaskComments: async (id: string, change: (stored: unknown, task: Record<string, unknown>) => unknown) => {
      const t = byId(id)
      if (!t) return null
      const result = change([], t)
      writes.push(`comment:${id}`)
      return { task: t, result }
    },
    updateUnifiedTask: async (id: string) => { writes.push(`update:${id}`); return byId(id) },
    completeUnifiedTask: async (id: string) => { writes.push(`complete:${id}`); return byId(id) },
    uncompleteUnifiedTask: async (id: string) => { writes.push(`reopen:${id}`); return byId(id) },
    deleteUnifiedTask: async (id: string) => { writes.push(`delete:${id}`) },
    createUnifiedTask: async (input: Record<string, unknown>) => { writes.push(`create:${String(input.created_by)}`); return { id: "new", ...input } },
    getMasterListItemById: async () => null,
    updateMasterListItem: async () => { throw new Error("not in this test") },
    deleteMasterListItem: async () => { throw new Error("not in this test") },
  })
  const path = load.resolve("../../app/api/admin/crm/tasks/route")
  delete load.cache[path]
  const route = load(path) as {
    GET: (r: Request) => Promise<Response>
    POST: (r: Request) => Promise<Response>
    PUT: (r: Request) => Promise<Response>
    DELETE: (r: Request) => Promise<Response>
  }
  const url = (q = "") => `https://example.test/api/admin/crm/tasks${q}`
  const put = (body: unknown) => route.PUT(new Request(url(), { method: "PUT", body: JSON.stringify(body) }))
  return {
    writes,
    list: async () => ((await (await route.GET(new Request(url()))).json()) as { tasks: { id: string }[] }).tasks.map((t) => t.id),
    create: (body: unknown) => route.POST(new Request(url(), { method: "POST", body: JSON.stringify(body) })),
    one: (id: string) => route.GET(new Request(url(`?id=${id}`))),
    put,
    del: (id: string) => route.DELETE(new Request(url(`?id=${id}`), { method: "DELETE" })),
  }
}

test("route: staff get none of his rows, in the list or by id; the founder gets them all", async () => {
  const staff = taskRoute(STAFF)
  assert.deepEqual(await staff.list(), ["theirs"])
  for (const id of ["his", "his-email", "poli", "sec", "named"]) assert.equal((await staff.one(id)).status, 404, id)
  assert.equal((await staff.one("theirs")).status, 200)
  const founder = taskRoute(FOUNDER)
  assert.deepEqual(await founder.list(), ALL.map((t) => t.id))
  assert.equal((await founder.one("his")).status, 200)
  // His named next owner: that row, by list and by id.
  const named = taskRoute(OUTSIDER_NOW_STAFF)
  assert.deepEqual(await named.list(), ["named", "theirs"])
  assert.equal((await named.one("named")).status, 200)
  assert.equal((await named.one("his")).status, 404)
})

test("route: staff's writes to his rows (fields, comments, completing, deleting) are answered as not found, and nothing is written", async () => {
  const admin = taskRoute(ADMIN, { fullAdmin: true })
  for (const id of ["his", "poli", "sec"]) {
    assert.equal((await admin.put({ id, title: "Changed" })).status, 404, id)
    assert.equal((await admin.put({ id, status: "completed" })).status, 404, id)
    assert.equal((await admin.put({ id, comment: { add: { content: "Checking in" } } })).status, 404, id)
    assert.equal((await admin.del(id)).status, 404, id)
  }
  assert.deepEqual(admin.writes, [])
  // Their own row still saves.
  assert.equal((await admin.put({ id: "theirs", title: "Changed" })).status, 200)
  assert.deepEqual(admin.writes, ["update:theirs"])
  // The founder writes his own.
  const founder = taskRoute(FOUNDER, { fullAdmin: true })
  assert.equal((await founder.put({ id: "his", comment: { add: { content: "Signed" } } })).status, 200)
  assert.deepEqual(founder.writes, ["comment:his"])
  // His named next owner may comment on that row, and on no other of his.
  const named = taskRoute(OUTSIDER_NOW_STAFF)
  assert.equal((await named.put({ id: "named", comment: { add: { content: "Sent it back signed" } } })).status, 200)
  assert.equal((await named.put({ id: "his", comment: { add: { content: "Nosy" } } })).status, 404)
  assert.deepEqual(named.writes, ["comment:named"])
})

// ── The creator keeps their task (founder, 2026-12-15) ────────────────────────────────────────────────────────────────
// "If someone opens a task, they should also be able to edit, close, reassign and delete. It is their task. Just because
// they need something from me, does not mean I need to take complete ownership over their work."

/** The teammate who put requests on his list, and a teammate who did not. Matched by roster name or address. */
const CREATOR: TaskViewer = { founder: false, name: "Staff Person", email: "staff@example.test", keys: KEYS }
const OTHER: TaskViewer = { founder: false, name: "Other Teammate", email: "other@example.test", keys: KEYS }

const REQUEST = { id: "request", ref: "TSK-7", title: "Approve the studio budget", assigned_to: "Invented Founder", created_by: "Staff Person", status: "not_started" }
const REQUEST_BY_EMAIL = { id: "request-email", ref: "TSK-8", title: "Sign the venue contract", assigned_to: "founder@example.test", created_by: "  STAFF@Example.test ", status: "not_started" }
const REQUEST_DONE = { id: "request-done", ref: "TSK-9", title: "Book the photographer", assigned_to: "Invented Founder", created_by: "staff   person", status: "completed" }
/** Rows the creator never reaches: a Polí and a security row naming them as creator and assigner, rows with no creator, and his own. */
const FORGED_POLI = { id: "forged-poli", ref: "TSK-10", title: "Budget follow-up from Polí", source: "poli", created_by: "Staff Person", assigned_by: "Staff Person", status: "not_started" }
const FORGED_SECURITY = { id: "forged-sec", ref: "TSK-11", title: "Rotate the budget key", source: "security-check", assigned_to: "Staff Person", created_by: "Staff Person", assigned_by: "Staff Person", status: "not_started" }
const NO_CREATOR = { id: "no-creator", ref: "TSK-12", title: "An older budget request", assigned_to: "Invented Founder", assigned_by: "Staff Person", status: "not_started" }
const UNKNOWN_CREATOR = { id: "unknown-creator", ref: "TSK-13", title: "A budget request from nobody", assigned_to: "Invented Founder", created_by: "Unknown", status: "not_started" }
const HIS_OWN = { id: "his-own", ref: "TSK-14", title: "His budget", assigned_to: "Invented Founder", created_by: "Invented Founder", status: "not_started" }
const HIS_OWN_BY_EMAIL = { id: "his-own-email", ref: "TSK-15", title: "His budget notes", assigned_to: "Invented Founder", created_by: "founder@example.test", status: "not_started" }
const MINE = [REQUEST, REQUEST_BY_EMAIL, REQUEST_DONE]
const NEVER = [FORGED_POLI, FORGED_SECURITY, NO_CREATOR, UNKNOWN_CREATOR, HIS_OWN, HIS_OWN_BY_EMAIL]
const CREATOR_ROWS = [...MINE, ...NEVER, THEIRS]
const ids = (rows: { id: string }[]) => rows.map((t) => t.id)

test("creator: a teammate sees a row of his they created, by roster name or address (any case or spacing); no one else does", () => {
  assert.deepEqual(visibleTasks(CREATOR_ROWS, CREATOR).map((t) => t.id), [...ids(MINE), "theirs"])
  assert.deepEqual(visibleTasks(CREATOR_ROWS, OTHER).map((t) => t.id), ["theirs"], "another teammate sees none of them")
  assert.deepEqual(visibleTasks(CREATOR_ROWS, FOUNDER).map((t) => t.id), CREATOR_ROWS.map((t) => t.id), "the founder sees all")
  for (const t of MINE) assert.ok(createdHisRow(t, CREATOR), t.id)
  // Only `created_by` names the creator: the field no save rewrites. "Unknown" and blanks name no one.
  assert.equal(rowCreatorKey(REQUEST_BY_EMAIL), "staff@example.test")
  for (const v of [undefined, "", "   ", "Unknown", " unknown "]) assert.equal(rowCreatorKey({ created_by: v }), null, String(v))
  // Fails closed: a viewer with no name and no address is no one's creator; the founder needs no exception.
  assert.ok(!maySeeTask(REQUEST, { ...CREATOR, name: null, email: null }))
  assert.ok(!maySeeTask(REQUEST, { ...CREATOR, name: "  ", email: "" }))
  assert.ok(!isRowCreator(REQUEST, FOUNDER))
  // A row that is not his is not made "theirs" by this rule: it was never hidden.
  assert.ok(!createdHisRow({ ...THEIRS, created_by: "Staff Person" }, OTHER))
})

test("creator: never a Polí or security row, whatever it names; never a row with no creator; never a row he created", () => {
  for (const t of NEVER) {
    assert.ok(!maySeeTask(t, CREATOR), t.id)
    assert.ok(!createdHisRow(t, CREATOR), t.id)
  }
  // A session that carries his roster name or address but is not his is still not his rows' creator.
  const lookalike: TaskViewer = { founder: false, name: "Invented Founder", email: "founder@example.test", keys: KEYS }
  assert.ok(!maySeeTask(HIS_OWN, lookalike))
  assert.ok(!maySeeTask(HIS_OWN_BY_EMAIL, lookalike))
  // The create stamps the roster name, or the address when there is none.
  assert.equal(creatorStamp("staff@example.test", " Staff Person "), "Staff Person")
  assert.equal(creatorStamp("staff@example.test", null), "staff@example.test")
  assert.equal(creatorStamp("staff@example.test", "  "), "staff@example.test")
})

test("creator: Ask finds their row by words and by reference; another teammate finds nothing", () => {
  assert.deepEqual(tasksMatching(CREATOR_ROWS, "budget", CREATOR, 10).tasks.map((t) => t.id), ["request"])
  assert.deepEqual(tasksMatching(CREATOR_ROWS, "budget", OTHER, 10), { tasks: [] })
  assert.equal(taskByRefFor(REQUEST, CREATOR)?.id, "request")
  assert.equal(taskByRefFor(REQUEST, OTHER), null)
  for (const t of NEVER) assert.equal(taskByRefFor(t, CREATOR), null, t.id)
})

async function askSetup() {
  const db = new MemoryAgentDb()
  const turn = "ask-turn1"
  const now = "2026-12-15T18:00:00.000Z"
  await createTask(db, newTask({ id: turn, property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:turn1" }, requestedBy: "member:staff01", now }), "member:staff01", now)
  for (const t of CREATOR_ROWS) db.col(TASKS_COLLECTION).set(t.id as string, { ...t })
  return { db, turn, now }
}

test("creator: Ask edits, completes, reopens and reassigns their row; another teammate, a forged or unattributed row: not found", async () => {
  const { db, turn, now } = await askSetup()
  const ask = (n: number, taskId: string, patch: Record<string, unknown>, viewer: TaskViewer = CREATOR) =>
    applyTaskEdit({ db, turnTaskId: turn, n, taskId, patch, by: viewer.founder ? "founder@example.test" : viewer.email!, actor: "member:staff01", viewer, now })
  await ask(1, "request", { due_date: "2026-12-30" })
  await ask(2, "request", { assigned_to: "Staff Person" })
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "request")!.assigned_to, "Staff Person")
  await ask(3, "request-email", { status: "completed" })
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "request-email")!.status, "completed")
  await ask(4, "request-done", { status: "in_progress" })
  const notFound = (e: unknown) => e instanceof AskRefused && e.status === 404
  await assert.rejects(ask(5, "request-done", { due_date: "2026-12-30" }, OTHER), notFound)
  for (const t of NEVER) await assert.rejects(ask(6, t.id, { due_date: "2026-12-30" }), notFound, t.id)
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "no-creator")!.due_date, undefined)
})

test("creator: the route lets them see, edit, comment on, complete, reopen, reassign and delete their row", async () => {
  // Not a full admin, and signed in under a name that is not the stamped roster name: the creator rule decides.
  const creator = taskRoute(CREATOR, { rows: CREATOR_ROWS, sessionName: "Staffer P." })
  assert.deepEqual(await creator.list(), [...ids(MINE), "theirs"])
  assert.equal((await creator.one("request")).status, 200)
  assert.equal((await creator.put({ id: "request", title: "Approve the studio budget by Friday" })).status, 200)
  assert.equal((await creator.put({ id: "request", comment: { add: { content: "Numbers attached" } } })).status, 200)
  assert.equal((await creator.put({ id: "request", assigned_to: "Staff Person" })).status, 200)
  assert.equal((await creator.put({ id: "request-email", status: "completed" })).status, 200)
  assert.equal((await creator.put({ id: "request-done", status: "in_progress" })).status, 200)
  assert.equal((await creator.del("request")).status, 200)
  assert.deepEqual(creator.writes, ["update:request", "comment:request", "update:request", "complete:request-email", "reopen:request-done", "delete:request"])
})

test("creator: another teammate, a full admin included, gets none of it; nor does the creator on a forged, unattributed or his own row", async () => {
  const other = taskRoute(OTHER, { rows: CREATOR_ROWS, fullAdmin: true })
  assert.deepEqual(await other.list(), ["theirs"])
  for (const t of MINE) {
    assert.equal((await other.one(t.id)).status, 404, t.id)
    assert.equal((await other.put({ id: t.id, title: "Changed" })).status, 404, t.id)
    assert.equal((await other.put({ id: t.id, comment: { add: { content: "Nosy" } } })).status, 404, t.id)
    assert.equal((await other.del(t.id)).status, 404, t.id)
  }
  assert.deepEqual(other.writes, [])
  const creator = taskRoute(CREATOR, { rows: CREATOR_ROWS, fullAdmin: true })
  for (const t of NEVER) {
    assert.equal((await creator.one(t.id)).status, 404, t.id)
    assert.equal((await creator.put({ id: t.id, status: "completed" })).status, 404, t.id)
    assert.equal((await creator.put({ id: t.id, comment: { add: { content: "Mine?" } } })).status, 404, t.id)
    assert.equal((await creator.del(t.id)).status, 404, t.id)
  }
  assert.deepEqual(creator.writes, [])
})

test("creator: the create stamps who made it from the session, never from the request", async () => {
  const route = taskRoute(CREATOR, { rows: CREATOR_ROWS, stamp: "Staff Person" })
  const res = await route.create({ title: "Approve the van rental", assigned_to: "Invented Founder", due_date: "2026-12-30", created_by: "Other Teammate" })
  assert.equal(res.status, 201)
  assert.deepEqual(route.writes, ["create:Staff Person"])
})

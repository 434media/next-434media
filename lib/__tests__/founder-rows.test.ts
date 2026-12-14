/**
 * Offline. The founder's To do rows are his alone (TSK-113; founder, 2026-12-14: "make sure that only I am able to see
 * my tasks and not anyone with access to the MCP/CRM that ask to see open tasks"). Which rows are his; that staff find
 * none of them in Ask by words or by reference; that the founder still sees them all; that a named next owner sees that
 * row and no other; and that the admin task route answers staff's reads and writes on his rows as not found. The
 * connector's and Slack's refusals are in connector-434.test.ts and poli-slack.test.ts, the dashboard's in
 * opportunity-save-navigation.test.ts. Every name and address here is invented.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { FounderRowsUnknown, founderRowKeys, isFounderRow, maySeeTask, visibleTasks, type TaskViewer } from "../founder-rows"
import { taskByRefFor, tasksMatching } from "../ask/task-find"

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
  assert.deepEqual(tasksMatching(ALL, "lease", STAFF, 10).map((t) => t.id), ["theirs"])
  assert.deepEqual(tasksMatching(ALL, "invented founder", STAFF, 10), [], "searching by his name finds nothing")
  assert.deepEqual(tasksMatching(ALL, "lease", FOUNDER, 10).map((t) => t.id), ["his", "his-email", "poli", "named", "theirs"])
  assert.equal(taskByRefFor(HIS, STAFF), null)
  assert.equal(taskByRefFor(POLI, ADMIN), null)
  assert.equal(taskByRefFor(HIS, FOUNDER)?.id, "his")
  assert.equal(taskByRefFor(NAMED, OUTSIDER_NOW_STAFF)?.id, "named")
  assert.equal(taskByRefFor(THEIRS, STAFF)?.id, "theirs")
})

// ── The admin task route ──────────────────────────────────────────────────────────────────────────────────────────

function mockModule(path: string, exports: unknown) {
  const filename = load.resolve(path)
  load.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule
}

/** The route with its stores replaced: the tasks above, and every write recorded rather than made. */
function taskRoute(viewer: TaskViewer, opts: { fullAdmin?: boolean } = {}) {
  const writes: string[] = []
  const byId = (id: string) => ALL.find((t) => t.id === id) ?? null
  mockModule("../../lib/auth", {
    getSession: async () => ({ email: viewer.founder ? "founder@example.test" : "staff@example.test", name: viewer.founder ? "Invented Founder" : "Staff Person", role: "crm_super_admin", emailVerified: true }),
    isAuthorizedAdmin: () => true,
    hasFullAdmin: async () => opts.fullAdmin === true,
  })
  mockModule("../../lib/founder-rows-server", { taskViewerOf: async () => viewer })
  mockModule("../../lib/core-model/route-helpers", { viewerOf: async () => ({ founder: viewer.founder }) })
  mockModule("../../lib/next-owner-server", { resolveNextOwner: async () => null })
  mockModule("../../lib/firestore-crm", {
    isTaskMigrationCompleted: async () => true,
    getUnifiedTasks: async () => ALL,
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
    createUnifiedTask: async () => { throw new Error("not in this test") },
    getMasterListItemById: async () => null,
    updateMasterListItem: async () => { throw new Error("not in this test") },
    deleteMasterListItem: async () => { throw new Error("not in this test") },
  })
  const path = load.resolve("../../app/api/admin/crm/tasks/route")
  delete load.cache[path]
  const route = load(path) as {
    GET: (r: Request) => Promise<Response>
    PUT: (r: Request) => Promise<Response>
    DELETE: (r: Request) => Promise<Response>
  }
  const url = (q = "") => `https://example.test/api/admin/crm/tasks${q}`
  const put = (body: unknown) => route.PUT(new Request(url(), { method: "PUT", body: JSON.stringify(body) }))
  return {
    writes,
    list: async () => ((await (await route.GET(new Request(url()))).json()) as { tasks: { id: string }[] }).tasks.map((t) => t.id),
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

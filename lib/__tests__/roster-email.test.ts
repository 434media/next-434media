/**
 * TSK-135: who gets an email about a post or a task comes from the live roster (`crm_team_members`), active people only.
 * A list of names and addresses in code used to decide it: it missed current staff, so a decision on their post told no
 * one, and it still held people who had left. Offline: an in-memory Firestore, invented people on the reserved .test
 * domain, every send faked.
 *
 * Run: tsx --test lib/__tests__/roster-email.test.ts
 */
import { after, afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { installMemoryFirestore } from "./helpers/memory-firestore"

const load = createRequire(__filename)
function mockModule(path: string, exports: unknown) {
  const filename = load.resolve(path)
  load.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule
}

// Invented. Two active people share the first name Robin; Dana has left.
const PEOPLE = [
  { name: "Quill Harrow", email: "quill@example.test", isActive: true },
  { name: "Robin Vale", email: "robin.vale@example.test", isActive: true },
  { name: "Robin Marsh", email: "robin.marsh@example.test", isActive: true },
  { name: "Dana Foxley", email: "dana@example.test", isActive: false },
]

const store = installMemoryFirestore(load)
function roster(people: Record<string, unknown>[] = PEOPLE) {
  const db = store.reset()
  people.forEach((p, i) => db.docs.set(`crm_team_members/m${i}`, p))
  return db
}
/** Make every roster read fail, as when Firestore is unreachable. */
function brokenRoster() {
  const db = store.reset()
  db.collection = () => { throw new Error("14 UNAVAILABLE") }
}

/** What a run logs, joined; the console is quiet while it runs. */
async function logged(fn: () => Promise<void>): Promise<string> {
  const { warn, error } = console
  const lines: string[] = []
  console.warn = console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")) }
  try { await fn() } finally { console.warn = warn; console.error = error }
  return lines.join("\n")
}

// ---- The server: the decision notice and the review notice ----
let post: Record<string, unknown>
let saved: Record<string, unknown>[] = []
let notices: { mentionedEmails: string[] }[] = []
let reviews: { to: string[]; replyTo?: string; html: string }[] = []
mockModule("../auth", {
  ...load("../auth"),
  getSession: async () => ({ email: "reviewer@example.test", name: "Invented Reviewer" }),
  isAuthorizedAdmin: () => true,
  canRunContent: async () => true,
  isCrmSuperAdmin: async () => true,
})
mockModule("../firestore-crm", {
  getContentPostById: async () => post,
  updateContentPost: async (_id: string, updates: Record<string, unknown>) => { saved.push(updates); return { ...post, ...updates } },
})
mockModule("../notifications", { sendCommentNotification: async (n: { mentionedEmails: string[] }) => { notices.push(n); return { success: true } } })
mockModule("../resend", {
  DEFAULT_FROM: "434 <no-reply@example.test>",
  getResend: () => ({ emails: { send: async (m: (typeof reviews)[number]) => { reviews.push(m); return { error: null } } } }),
})

async function decide(user: string) {
  post = { id: "post-1", title: "Invented post", user, status: "needs_approval" }
  saved = []
  notices = []
  const { POST } = load("../../app/api/admin/crm/content-posts/[id]/decision/route") as {
    POST: (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
  }
  const req = new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ decision: "approved" }) })
  const res = await POST(req, { params: Promise.resolve({ id: "post-1" }) })
  return { status: res.status, body: (await res.json()) as { notified?: boolean }, told: notices.flatMap((n) => n.mentionedEmails) }
}

async function review(user: string) {
  reviews = []
  const { notifyContentNeedsApproval } = load("../content-approval-notification") as typeof import("../content-approval-notification")
  await notifyContentNeedsApproval({ id: "post-1", title: "Invented post", user, status: "needs_approval" } as never)
  assert.equal(reviews.length, 1, "the reviewers are told either way")
  return reviews[0]
}

test("a decision reaches the assignee on the live roster, by full name or first name, any case", async () => {
  roster()
  for (const user of ["Quill Harrow", "quill", "  QUILL  harrow "]) {
    const r = await decide(user)
    assert.deepEqual(r.told, ["quill@example.test"], user)
    assert.equal(r.body.notified, true, user)
  }
  // A full name is clear even when the first name is shared.
  assert.deepEqual((await decide("Robin Marsh")).told, ["robin.marsh@example.test"])
})

test("someone no longer active gets nothing, by either name", async () => {
  roster()
  for (const user of ["Dana Foxley", "Dana"]) {
    const r = await decide(user)
    assert.deepEqual(r.told, [], user)
    assert.equal(r.status, 200)
  }
})

test("a first name two active people share reaches neither, and the log says so without an address", async () => {
  roster()
  const log = await logged(async () => assert.deepEqual((await decide("Robin")).told, []))
  assert.match(log, /matches 2 active people/)
  assert.doesNotMatch(log, /@|robin/i)
  // Someone who has left does not make a name ambiguous, and one address on two records is one person.
  roster([...PEOPLE.slice(0, 2), { ...PEOPLE[2], isActive: false }, { ...PEOPLE[1], name: "Robin V" }])
  assert.deepEqual((await decide("Robin")).told, ["robin.vale@example.test"])
  // A namesake with no address still makes it a guess.
  roster([PEOPLE[1], { name: "Robin Marsh", email: "", isActive: true }])
  await logged(async () => assert.deepEqual((await decide("Robin")).told, []))
})

test("a roster that cannot be read never fails the decision or the review notice", async () => {
  brokenRoster()
  const log = await logged(async () => {
    const r = await decide("Quill Harrow")
    assert.equal(r.status, 200)
    assert.equal(r.body.notified, false)
    assert.equal(saved[0]?.status, "approved", "the decision is recorded")
    assert.equal((await review("Quill Harrow")).replyTo, undefined)
  })
  assert.match(log, /roster could not be read/)
})

test("the review notice's reply-to is the live assignee, and nobody when they have left or the name is shared", async () => {
  roster()
  assert.equal((await review("Quill Harrow")).replyTo, "quill@example.test")
  await logged(async () => {
    for (const user of ["Dana Foxley", "Robin", "Nobody Here"]) {
      const m = await review(user)
      assert.equal(m.replyTo, undefined, user)
      assert.doesNotMatch(m.html, /Replying to this email reaches/, user)
    }
  })
})

// ---- The client: task assignment and @mentions, from the team the page loaded ----
const { JSDOM } = load("jsdom")
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/admin/tasks" })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
if (!("navigator" in globalThis)) Object.assign(globalThis, { navigator: dom.window.navigator }) // Node 20
const { act, createElement } = load("react") as typeof import("react")
const { createRoot } = load("react-dom/client") as typeof import("react-dom/client")
const { useTaskHandlers, EMPTY_TASK_FORM } = load("../../hooks/useTaskHandlers") as typeof import("../../hooks/useTaskHandlers")
const originalFetch = globalThis.fetch
let root: ReturnType<typeof createRoot> | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  globalThis.fetch = originalFetch
})
after(() => dom.window.close())

/** The map both pages build from GET /api/admin/team-members: active people, address to name. */
const TEAM = Object.fromEntries(PEOPLE.filter((p) => p.isActive).map((p) => [p.email, p.name]))

/** The hook as a page mounts it, and what it posts to the notifications route. */
async function handlers(o: { assigned_to?: string; secondary?: string[]; comment?: string; taskId?: string }) {
  const sent: { notificationType?: string; assignedEmails?: string[]; mentionedEmails?: string[] }[] = []
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (String(input) === "/api/admin/crm/notifications") sent.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ success: true, id: "task-1", task: { comments: [] } }))
  }) as typeof fetch
  let api!: ReturnType<typeof useTaskHandlers>
  const nothing = () => undefined
  const props = {
    tasks: [], selectedTask: { id: o.taskId ?? "", title: "Invented task", comments: [] },
    taskForm: { ...EMPTY_TASK_FORM, title: "Invented task", due_date: "2026-12-30", assigned_to: o.assigned_to ?? "", secondary_assigned_to: o.secondary ?? [] },
    taskAttachments: [], showTaskModal: true, currentUser: { name: "Invented Reviewer", email: "reviewer@example.test" },
    teamMembersMap: TEAM, newLink: "", newComment: o.comment ?? "", assigneeFilter: "all", loadTasks: async () => undefined,
    taskOpenedFromLinkedPanel: false, currentOpportunityForLinked: null, setTasks: nothing, setSelectedTask: nothing, setTaskForm: nothing,
    setTaskAttachments: nothing, setShowTaskModal: nothing, setToast: nothing, setNewLink: nothing, setNewComment: nothing,
    setTaskOpenedFromLinkedPanel: nothing, setLinkedTasks: nothing, setShowLinkedTasksPanel: nothing,
  } as unknown as Parameters<typeof useTaskHandlers>[0]
  const Page = () => { api = useTaskHandlers(props); return null }
  root = createRoot(document.createElement("div"))
  await act(async () => root!.render(createElement(Page)))
  return { api, sent }
}

test("a new task tells the live assignees, and no one who has left or whose first name is shared", async () => {
  const { api, sent } = await handlers({ assigned_to: "Quill Harrow", secondary: ["Robin Vale", "Dana Foxley", "Robin"] })
  await act(async () => { await api.handleSaveTask() })
  assert.deepEqual(sent.map((s) => [s.notificationType, s.assignedEmails]), [["assignment", ["quill@example.test", "robin.vale@example.test"]]])
})

test("an @mention reaches the live person, by full name or by first name alone", async () => {
  for (const [comment, expected] of [
    ["@Quill Harrow please look", ["quill@example.test"]],
    ["@quill please look", ["quill@example.test"]],
    ["@Robin Marsh and @Quill", ["robin.marsh@example.test", "quill@example.test"]],
    ["@Robin please look", []],
    ["@Dana Foxley please look", []],
  ] as const) {
    const { api, sent } = await handlers({ comment, taskId: "task-1" })
    await act(async () => { await api.handleAddComment() })
    assert.deepEqual(sent.flatMap((s) => s.mentionedEmails ?? []), expected, comment)
  }
})

test("no list of staff names and addresses is left in the CRM's shared types", () => {
  const types = load("../../components/crm/types") as Record<string, unknown>
  for (const gone of ["TEAM_MEMBERS", "OWNER_MAP", "getTaskOwner"]) assert.equal(gone in types, false, gone)
  assert.doesNotMatch(readFileSync(load.resolve("../../components/crm/types"), "utf8"), /[\w.]@[\w-]+\.\w/, "an address")
})

// ---- The roster route: a read writes nothing (review 2026-12-09), and the owners' records are still kept ----
const OWNER = "owner@example.test"
type RosterRoute = Record<"GET" | "POST" | "PATCH" | "DELETE", (req?: Request) => Promise<Response>>
async function withRosterRoute(fn: (route: RosterRoute) => Promise<void>) {
  const { ADMIN_OWNER_EMAILS: before, VERCEL_ENV: env } = process.env
  process.env.ADMIN_OWNER_EMAILS = OWNER
  delete process.env.VERCEL_ENV
  try { await fn(load("../../app/api/admin/team-members/route") as RosterRoute) } finally {
    if (before === undefined) delete process.env.ADMIN_OWNER_EMAILS; else process.env.ADMIN_OWNER_EMAILS = before
    if (env !== undefined) process.env.VERCEL_ENV = env
  }
}
const send = (method: string, body?: unknown, query = "") =>
  new Request(`http://localhost/api/admin/team-members${query}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })
const ownerIn = (db: ReturnType<typeof roster>) => [...db.all("crm_team_members").values()].filter((m) => m.email === OWNER)

test("reading the team list writes nothing, with an owner's record missing or on a lower role", () => withRosterRoute(async ({ GET }) => {
  for (const people of [PEOPLE, [...PEOPLE, { name: "Invented Owner", email: OWNER, isActive: true, role: "crm_only" }]]) {
    const db = roster(people)
    const res = await GET()
    assert.equal(((await res.json()) as { data: unknown[] }).data.length, people.length)
    assert.equal(db.writes, 0)
  }
}))

test("an owner who is removed, demoted or missing is a super admin on the list again after the change", () => withRosterRoute(async ({ POST, PATCH, DELETE }) => {
  const owner = { name: "Invented Owner", email: OWNER, isActive: true, role: "crm_super_admin" }
  const changes: [string, Record<string, unknown>[], () => Promise<Response>][] = [
    ["demoted", [owner], () => PATCH(send("PATCH", { id: "m0", role: "crm_only" }))],
    ["removed", [owner], () => DELETE(send("DELETE", undefined, "?id=m0"))],
    ["missing", [], () => POST(send("POST", { name: "New Person" }))],
  ]
  for (const [what, people, change] of changes) {
    const db = roster(people)
    assert.equal((await change()).status, 200, what)
    assert.deepEqual(ownerIn(db).map((m) => [m.role, m.isActive]), [["crm_super_admin", true]], what)
  }
}))

test("a failed owner check never fails the roster change", () => withRosterRoute(async ({ PATCH }) => {
  const db = roster([PEOPLE[0]])
  db.failAt = 2 // the change is the first write, the owner's record the second
  await logged(async () => assert.equal((await PATCH(send("PATCH", { id: "m0", isActive: false }))).status, 200))
  assert.equal(db.all("crm_team_members").get("m0")?.isActive, false)
}))

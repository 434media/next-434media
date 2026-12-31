/**
 * The comment notice (POST /api/admin/crm/notifications): each recipient is one active person on the team roster, the
 * author comes from the session, and the button opens the stored task or post. Offline: an in-memory Firestore, invented
 * people, every send faked, and no network.
 *
 * Run: tsx --test lib/__tests__/comment-notice.test.ts
 */
import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { installMemoryFirestore } from "./helpers/memory-firestore"
import { TEAM_MEMBER_EMAIL_DOMAIN } from "../team-member-email"

const load = createRequire(__filename)
function mockModule(path: string, exports: unknown) {
  const filename = load.resolve(path)
  load.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule
}
globalThis.fetch = async () => { throw new Error("this test has no network") }
delete process.env.NEXT_PUBLIC_BASE_URL

// Invented people on the workspace domain, which a team member's address must be on.
const at = (who: string) => `${who}@${TEAM_MEMBER_EMAIL_DOMAIN}`
const OUTSIDE = "someone@example.test"
const PEOPLE = [
  { name: "Quill Harrow", email: at("quill.invented"), isActive: true },
  { name: "Robin Vale", email: at("robin.invented") }, // Active unless switched off.
  { name: "Dana Foxley", email: at("dana.invented"), isActive: false },
  { name: "Two Addresses", email: `${OUTSIDE}, ${at("pair.invented")}`, isActive: true },
  { name: "Outside Person", email: OUTSIDE, isActive: true },
  { name: "Invented Founder", email: at("founder.invented"), isActive: true },
]
process.env.ADMIN_FOUNDER_EMAIL = at("founder.invented")
const QUILL = PEOPLE[0].email
const ROBIN = PEOPLE[1].email

const store = installMemoryFirestore(load)
let session: { email: string; name: string } | null
let admin: boolean
let sent: { to: string; subject: string; html: string }[]
let sendError: { name: string; message: string } | null
mockModule("../auth", { ...load("../auth"), getSession: async () => session, isAuthorizedAdmin: () => admin })
mockModule("../resend", {
  DEFAULT_FROM: "434 <no-reply@example.test>",
  getResend: () => ({ emails: { send: async (m: (typeof sent)[number]) => { sent.push(m); return { error: sendError } } } }),
})
const { POST } = load("../../app/api/admin/crm/notifications/route") as { POST: (req: Request) => Promise<Response> }

let db: ReturnType<typeof store.reset>
beforeEach(() => {
  session = { email: QUILL, name: "Name On The Session" }
  admin = true
  sent = []
  sendError = null
  db = store.reset()
  db.docs.set("crm_meta/task_migration", { completed: true })
  PEOPLE.forEach((p, i) => db.docs.set(`crm_team_members/m${i}`, p))
  db.docs.set("crm_tasks/task-1", { title: "Invented task", assigned_to: "Robin Vale" })
  db.docs.set("crm_tasks/task-2", { title: "The founder's own", assigned_to: "Invented Founder", created_by: "Invented Founder" })
  db.docs.set("crm_content_posts/post-1", { title: "Invented post" })
})

/** What the task drawer posts, with any changes, and the answer. The console is quiet while it runs. */
async function post(over: Record<string, unknown> = {}) {
  const { log, warn, error } = console
  console.log = console.warn = console.error = () => undefined
  try {
    const comment = { id: "c1", content: "Please look", author_name: "Name In The Request", author_email: ROBIN, created_at: "2026-12-30T15:00:00.000Z", mentions: [ROBIN] }
    const body = { taskId: "task-1", taskTitle: "Invented task", comment, mentionedEmails: [ROBIN], ...over }
    const res = await POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }))
    return { status: res.status, body: (await res.json()) as { success?: boolean; error?: string } }
  } finally { Object.assign(console, { log, warn, error }) }
}
const inApp = () => [...db.all("crm_notifications").values()]
const hrefs = () => sent.flatMap((m) => [...m.html.matchAll(/href="([^"]*)"/g)].map((h) => h[1]))

test("a mention reaches the active team member, once, with the email as it was", async () => {
  assert.deepEqual(await post({ mentionedEmails: [ROBIN, ` ${ROBIN.toUpperCase()} `] }), { status: 200, body: { success: true } })
  assert.deepEqual(sent.map((m) => m.to), [ROBIN])
  assert.equal(sent[0].subject, "[434 Media CRM] You were mentioned in: Invented task")
  assert.match(sent[0].html, /Please look/)
  assert.match(sent[0].html, />\s*View Task\s*<\/a>/)
})

test("an entry that is not exactly one active team member's address gets nothing", async () => {
  for (const entry of [
    at("nobody.invented"), // On the domain, not on the roster.
    PEOPLE[2].email, // No longer active.
    OUTSIDE, // On the roster, not on the domain.
    PEOPLE[3].email, // Two addresses, even when a roster record holds the same text.
    `${OUTSIDE}, ${ROBIN}`,
    `${ROBIN}, ${QUILL}`,
    `${ROBIN};${QUILL}`,
    `Robin Vale <${ROBIN}>`,
    "",
    42,
  ]) {
    assert.deepEqual(await post({ mentionedEmails: [entry] }), { status: 200, body: { success: true } }, String(entry))
    assert.deepEqual(sent, [], String(entry))
  }
  // The others on the list still get theirs.
  await post({ mentionedEmails: [OUTSIDE, ROBIN] })
  assert.deepEqual(sent.map((m) => m.to), [ROBIN])
})

test("the author is the signed-in person, by their roster name, else by their address", async () => {
  await post()
  assert.match(sent[0].html, /Quill Harrow commented on/)
  session = { email: at("owner.invented"), name: "Robin Vale" }
  await post()
  assert.ok(sent[1].html.includes(`${at("owner.invented")} commented on`))
  for (const m of sent) assert.doesNotMatch(m.html, /Name In The Request|Name On The Session|Robin Vale/)
})

test("the button opens the stored task or post, whatever link the request holds", async () => {
  const taskUrl = "https://elsewhere.example.test/page"
  await post({ taskUrl })
  await post({ taskUrl, taskId: "post-1", isContentPost: true })
  assert.deepEqual(hrefs(), [
    "https://434media.com/admin/tasks?openTask=task-1",
    "https://434media.com/admin/content?openContent=post-1",
  ])
})

test("with no stored record the signed-in person may see, the notice goes out without a button", async () => {
  await post({ taskId: "gone", taskUrl: "https://elsewhere.example.test/page" })
  await post({ taskId: "task-2" }) // A founder's row reads as not found (lib/founder-rows.ts).
  await post({ taskId: "task-1", isContentPost: true })
  await post({ taskId: { not: "an id" } })
  const collection = db.collection.bind(db)
  db.collection = (path) => { if (path === "crm_tasks") throw new Error("14 UNAVAILABLE"); return collection(path) }
  await post()
  assert.equal(sent.length, 5)
  assert.deepEqual(hrefs(), [])
  for (const m of sent) assert.doesNotMatch(m.html, /View Task|undefined|null/)
})

test("a roster that cannot be read sends nothing and says so", async () => {
  const collection = db.collection.bind(db)
  db.collection = (path) => { if (path === "crm_team_members") throw new Error("14 UNAVAILABLE"); return collection(path) }
  assert.deepEqual(await post(), { status: 200, body: { success: false, error: "The team roster could not be read" } })
  assert.deepEqual(sent, [])
  assert.deepEqual(inApp(), [])
})

test("when the send fails, the same people get the notice in the app, from the same author", async () => {
  sendError = { name: "invented", message: "refused" }
  assert.deepEqual(await post({ mentionedEmails: [ROBIN, at("nobody.invented")] }), { status: 200, body: { success: false, error: "1 emails failed to send" } })
  assert.deepEqual(inApp().map((n) => [n.recipient_email, n.comment_author, n.comment_preview]), [[ROBIN, "Quill Harrow", "Please look"]])
})

test("the route's refusals are as they were, and send nothing", async () => {
  assert.deepEqual(await post({ comment: undefined }), { status: 400, body: { error: "Missing required fields: taskId, taskTitle, comment, mentionedEmails" } })
  admin = false
  assert.equal((await post()).status, 403)
  session = null
  assert.equal((await post()).status, 401)
  assert.deepEqual(sent, [])
})

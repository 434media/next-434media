/**
 * TSK-135: who gets an email about a post or a task comes from the live roster (`crm_team_members`), active people only.
 * A list of names and addresses in code used to decide it: it missed current staff, so a decision on their post told no
 * one, and it still held people who had left. Offline: an in-memory Firestore, invented people on the reserved .test
 * domain, every send faked.
 *
 * Run: tsx --test lib/__tests__/roster-email.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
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
  getSession: async () => ({ email: "reviewer@example.test", name: "Invented Reviewer" }),
  isAuthorizedAdmin: () => true,
  canRunContent: async () => true,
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

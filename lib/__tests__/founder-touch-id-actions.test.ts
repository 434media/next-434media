/**
 * Offline. Touch ID on the actions other people also use: changing admin access, sending email, publishing (founder,
 * 2026-12-30, "only mine"; requireStepUpIfFounder in lib/founder-step-up-server.ts).
 *
 * The real handlers run here, with the real session cookie, roster decision, role guards, founder guard and step-up
 * check. Only the edges are stood in for: the request's cookies, Firestore (in memory), Resend, the publisher and the
 * records each route reads. `log` holds every read, write, email and post a handler makes past its gates, so "nothing
 * was done" is an empty log.
 *
 * The condition that matters most: everyone who is not the founder keeps exactly the gate they had.
 * Run: tsx --test lib/__tests__/founder-touch-id-actions.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { NextRequest } from "next/server"
import { stubModule } from "./helpers/stub-module"
import { SESSION_COOKIE, signPayload, type AdminRole } from "../session-cookie"
import { STEP_UP_COOKIE, newSecret, sessionKey, stepUpRecordId } from "../founder-step-up"
import type { ContentPost } from "../../components/crm/types"

const PEOPLE = {
  founder: { email: "founder@example.test", role: "crm_super_admin" },
  /** The second owner: a super admin by ADMIN_OWNER_EMAILS, and not the founder. */
  owner: { email: "owner@example.test", role: "crm_super_admin" },
  superAdmin: { email: "super@example.test", role: "crm_super_admin" },
  fullAdmin: { email: "full@example.test", role: "full_admin" },
  /** The person who runs the brands' posts: crm_only, with the content permission. */
  editor: { email: "editor@example.test", role: "crm_only", permissions: ["content"] },
  intern: { email: "intern@example.test", role: "intern" },
} as const satisfies Record<string, { email: string; role: AdminRole; permissions?: readonly string[] }>
type Person = keyof typeof PEOPLE

process.env.ADMIN_SESSION_SECRET = randomBytes(32).toString("base64url")
process.env.UNSUBSCRIBE_SECRET = "made-up-test-secret" // outreach is not sent without an opt-out link
process.env.ADMIN_FOUNDER_EMAIL = PEOPLE.founder.email
process.env.ADMIN_OWNER_EMAILS = `${PEOPLE.founder.email},${PEOPLE.owner.email}`
process.env.VERCEL_ENV = "production" // the publisher's routes write on production only

// ── The edges ───────────────────────────────────────────────────────────────────────────────────────────────────────

let log: string[] = []
const jar = new Map<string, string>()
type Doc = Record<string, unknown>
const tables = new Map<string, Map<string, Doc>>()
const table = (name: string) => tables.get(name) ?? tables.set(name, new Map()).get(name)!
let stepUpStoreDown = false
let stepUpReads = 0

/** The Firestore calls these handlers make. Sign-in's own roster queries are not logged; a record's read or write is. */
function collection(name: string) {
  const docs = table(name)
  const snap = (id: string) => ({ id, exists: docs.has(id), data: () => docs.get(id), ref: ref(id) })
  const ref = (id: string) => ({
    get: async () => {
      if (name === "founder_step_ups") {
        stepUpReads++
        if (stepUpStoreDown) throw new Error("the store is down")
      } else log.push(`read ${name}`)
      return snap(id)
    },
    update: async (d: Doc) => {
      log.push(`write ${name} ${id} ${Object.keys(d).filter((k) => k !== "updated_at").sort().join()}`)
      docs.set(id, { ...docs.get(id), ...d })
    },
    delete: async () => {
      log.push(`delete ${name} ${id}`)
      docs.delete(id)
    },
  })
  return {
    doc: ref,
    add: async (d: Doc) => {
      log.push(`add ${name}`)
      docs.set("new-1", d)
      return { id: "new-1" }
    },
    where: (field: string, _op: string, value: unknown) => ({
      limit: () => ({
        get: async () => {
          const found = [...docs].filter(([, d]) => d[field] === value).map(([id]) => snap(id))
          return { docs: found, size: found.length, empty: found.length === 0 }
        },
      }),
    }),
  }
}
const es = (exports: Record<string, unknown>) => ({ __esModule: true, ...exports })
stubModule(require.resolve("next/headers"), {
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
  headers: async () => new Headers({ "sec-fetch-site": "same-origin" }),
})
stubModule(require.resolve("../firebase-admin"), es({ getDb: () => ({ collection }) }))
stubModule(require.resolve("../resend"), {
  getResend: () => ({ emails: { send: async () => (log.push("EMAIL"), { data: { id: "email-1" }, error: null }) } }),
  OUTREACH_FROM: "434 Media <hello@send.example.test>",
  RESEND_DOMAIN: "send.example.test",
  assertVerifiedSender: () => {},
  INQUIRY_REPLY_ADDRESS: "build@example.test",
  assertInquirySender: () => {},
})
stubModule(require.resolve("../outbound-gates"), {
  assertSendsRunning: async () => {},
  isSendsStopped: () => false,
  lookupWall: async () => ({ kind: "send" }),
  outreachConsentDecision: async () => ({ kind: "send", overridden: false }),
  HARD_SUPPRESSIONS: [],
})
stubModule(require.resolve("../firestore-suppression"), { suppressionReason: async () => null })
stubModule(require.resolve("../mailchimp-analytics"), { getMailchimpMemberProfile: async () => ({ audiences: [], lookupFailed: false }) })
stubModule(require.resolve("../core-model/messages-server"), { recordMessage: async () => ({ recorded: true }) })
stubModule(require.resolve("../agent/review-server"), es({ closeArrivalLive: async () => ({ closed: true }), setAsideDraft: async () => true }))
stubModule(require.resolve("../core-model/route-helpers"), es({ viewerOf: async () => ({}) }))

// A lead, with a sequence when a test gives it one.
let sequence: Record<string, unknown> | undefined
const lead = () => ({ id: "lead-1", email: "lead@example.com", company: "Example Co", status: "new", source: "inbound", outreach_draft: "Hello", outreach_sequence: sequence })
stubModule(require.resolve("../firestore-leads"), {
  getLeadById: async () => (log.push("read lead"), lead()),
  updateLead: async () => (log.push("write lead"), lead()),
  recordResendEmailId: async () => {},
  appendLeadActivity: async () => {},
  updateLeadSequenceTx: async (_id: string, fn: (cur: unknown) => { next?: Record<string, unknown>; result: unknown }) => {
    const out = fn(sequence)
    if (out.next) {
      sequence = out.next
      log.push(`write sequence ${String(out.next.status)}`)
    }
    return out.result
  },
})
stubModule(require.resolve("../outreach-sequence"), { runSequenceStep: async () => (log.push("EMAIL"), { action: "sent" }), advanceSequence: (s: unknown) => s })
stubModule(require.resolve("../outreach-templates"), { getSequenceTemplates: async () => ({}) })
stubModule(require.resolve("../ai-gateway-text"), { generateGatewayText: async () => (log.push("draft written"), "Hello"), GATEWAY_TEXT_MODELS: {} })
stubModule(require.resolve("../firestore-contact-forms"), { getContactFormById: async () => (log.push("read inquiry"), { id: "form-1", email: "visitor@example.com" }) })
stubModule(require.resolve("../brand-share-send"), es({
  sendBrandShare: async () => (log.push("EMAIL"), { ok: true, share: { id: "share-1", version_id: "v1", expires_at: "2099-01-01T00:00:00.000Z", resend_message_id: "email-1" } }),
}))
stubModule(require.resolve("../brand-share-deps"), es({ liveShareDeps: () => ({}) }))

// A Create row: one post the publisher can post, and one that waits for approval and goes out by hand.
const FINGERPRINT = "b".repeat(64)
const contentPost = (over: Partial<ContentPost>): ContentPost => ({
  id: "post-1", user: "Editor", date_created: "2026-12-01", status: "approved", title: "News", links: [], assets: [{ url: "https://x.example/1.jpg", kind: "image" }],
  social_platforms: ["instagram", "facebook"], social_copy: "Caption.", date_to_post: "2026-12-01", canva_design_id: "DAGabc123", export_fingerprint: FINGERPRINT,
  create_row_id: "row-0001", create_format: "feed", created_at: "t", updated_at: "t", ...over,
})
let posts: ContentPost[] = []
const readPosts = <T,>(v: T): T => (log.push("read posts"), v)
stubModule(require.resolve("../firestore-crm"), {
  getContentPostsByCreateRow: async () => readPosts(posts),
  getContentPostById: async (id: string) => readPosts(posts.find((p) => p.id === id) ?? null),
  updateContentPost: async (id: string, d: Partial<ContentPost>) => (log.push(`write post ${String(d.status)}`), { ...posts[0], id, ...d }),
  approveHandPost: async (id: string) => void log.push(`approve ${id}`),
  decideOwnedMeta: async () => void log.push("approve"),
  recordHandPost: async () => void log.push("record hand post"),
  ownedMetaPermissionBlocked: async () => false,
  ownedMetaRuntimeEnabled: async () => true,
  ownedMetaStore: () => ({
    read: async () => (log.push("read batch"), { batch: { id: "batch-1", hash: "hash-1", approval: { by: "Editor" }, claim: null, manifest: { brand: "milcity", revision: 1, assets: [] }, jobs: { instagram: { status: "pending" }, facebook: { status: "pending" } } }, archived: [] }),
    update: async () => void log.push("write batch"),
    event: async () => {},
  }),
})
stubModule(require.resolve("../owned-meta-execution"), es({
  ownedMetaDeploymentEnabled: async () => (log.push("read switch"), true),
  ownedMetaBrandEnabled: async () => true,
  ownedMetaSourceOrigins: () => [],
  prepareOwnedMetaBatch: async () => (log.push("prepare"), { id: "batch-1" }),
  ownedMetaProviderFor: async () => ({ provider: {} }),
  executeOwnedMeta: async () => (log.push("POSTED"), { id: "batch-1" }),
  recordOwnedMetaFailure: async ({ error }: { error: Error }) => ({ message: error.message, status: 409 }),
}))
stubModule(require.resolve("../notifications"), { sendCommentNotification: async () => ({ success: true }) })
stubModule(require.resolve("../firestore-team-members"), { activeMemberEmail: async () => null })

// ── Signing in, and the handlers ────────────────────────────────────────────────────────────────────────────────────

const EXPIRES = new Date(Date.now() + 12 * 3600_000)
/** A fresh start: the roster, the row and an empty log, with this person signed in (null: nobody). */
function as(person: Person | null, o: { verified?: boolean; steppedUp?: boolean | "expired" | "another session" } = {}) {
  tables.clear()
  jar.clear()
  stepUpStoreDown = false
  stepUpReads = 0
  sequence = undefined
  posts = [contentPost({ owned_meta: { batchId: "batch-1" } as unknown as ContentPost["owned_meta"] })]
  for (const [id, p] of Object.entries(PEOPLE)) table("crm_team_members").set(id, { name: id, isActive: true, ...p })
  table("crm_team_members").set("member", { name: "Made Up", email: "made.up@434media.com", role: "crm_only", isActive: true })
  if (person) {
    const { email, role } = PEOPLE[person]
    const payload = Buffer.from(JSON.stringify({ user: { email, name: person, role, emailVerified: o.verified !== false }, expiresAt: EXPIRES.toISOString() })).toString("base64url")
    jar.set(SESSION_COOKIE, `${payload}.${signPayload(payload)}`)
    if (o.steppedUp) {
      const token = newSecret()
      jar.set(STEP_UP_COOKIE, token)
      const session = o.steppedUp === "another session" ? new Date(EXPIRES.getTime() - 3600_000) : EXPIRES
      table("founder_step_ups").set(stepUpRecordId(token), { email, session_key: sessionKey(email, session), expires_at: new Date(Date.now() + (o.steppedUp === "expired" ? -1000 : 60_000)).toISOString() })
    }
  }
  log = []
}

const req = (method: string, body?: unknown, query = "") => new NextRequest(`https://admin.example.test/api/admin/x${query}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const params = <T,>(p: T) => ({ params: Promise.resolve(p) })
const at = params({ id: "x" })

const team = () => import("../../app/api/admin/team-members/route")
const patchMember = async (body: Doc) => (await team()).PATCH(req("PATCH", { id: "member", ...body }))
const sequencePost = async (body: Doc) => (await import("../../app/api/admin/leads/[id]/sequence/route")).POST(req("POST", body), at)
const rowPost = async (body: Doc) => (await import("../../app/api/admin/content/rows/[rowId]/route")).POST(req("POST", body), params({ rowId: "row-0001" }))
const publisherPost = async (body: Doc) => (await import("../../app/api/admin/crm/content-posts/[id]/owned-meta/route")).POST(req("POST", { batchId: "batch-1", hash: "hash-1", ...body }), at)
const STEPS = [1, 2, 3].map((n) => ({ n, subject: "Hello", body: "Hello" }))
const PAUSED = { status: "paused", steps: STEPS, next_step: 2, enrolled_at: "2026-12-01T00:00:00.000Z" }

interface Covered {
  run: () => Promise<Response>
  /** What the log holds when the action really happened. */
  did: RegExp
  /** Everyone but the founder who may do it today. */
  others: readonly Person[]
  /** Someone the route's own gate refuses today. */
  refused: Person
}
const ACCESS = { others: ["superAdmin", "owner"], refused: "fullAdmin" } as const satisfies Partial<Covered>
const EMAIL = { others: ["fullAdmin", "superAdmin", "owner"], refused: "editor" } as const satisfies Partial<Covered>
const PUBLISH = { did: /POSTED/, refused: "intern" } as const satisfies Partial<Covered>
const COVERED: Record<string, Covered> = {
  "add a member": { run: async () => (await team()).POST(req("POST", { name: "New Person", email: "new.person@434media.com", role: "full_admin" })), did: /add crm_team_members/, ...ACCESS },
  "delete a member": { run: async () => (await team()).DELETE(req("DELETE", undefined, "?id=member")), did: /delete crm_team_members member/, ...ACCESS },
  "change a role": { run: () => patchMember({ role: "full_admin" }), did: /write crm_team_members member role/, ...ACCESS },
  "change an address": { run: () => patchMember({ email: "moved.person@434media.com" }), did: /write crm_team_members member email/, ...ACCESS },
  "reactivate a member": { run: () => patchMember({ isActive: true }), did: /write crm_team_members member isActive/, ...ACCESS },
  "send outreach": { run: async () => (await import("../../app/api/admin/leads/[id]/send-outreach/route")).POST(req("POST", { subject: "Hello" }), at), did: /EMAIL/, ...EMAIL },
  "enroll in a sequence": { run: () => sequencePost({ action: "enroll", steps: STEPS }), did: /EMAIL/, ...EMAIL },
  "resume a sequence": { run: () => ((sequence = PAUSED), sequencePost({ action: "resume" })), did: /write sequence active/, ...EMAIL },
  "reply to an inquiry": { run: async () => (await import("../../app/api/admin/contact-forms/[id]/reply/route")).POST(req("POST", { to: "visitor@example.com", subject: "Hello", body: "Hello" }), at), did: /EMAIL/, ...EMAIL },
  "share a brand book": { run: async () => (await import("../../app/api/admin/brands/[id]/shares/route")).POST(req("POST", { email: "vendor@example.com", country: "United States" }), params({ id: "milcity" })), did: /EMAIL/, ...EMAIL },
  "publish from the row drawer": { run: () => rowPost({ action: "publish", postId: "post-1", hash: "hash-1" }), others: ["editor", "superAdmin", "owner"], ...PUBLISH },
  "publish from the post drawer": { run: () => publisherPost({ action: "execute", early: true }), others: ["editor", "fullAdmin", "superAdmin", "owner"], ...PUBLISH },
  // Owners only, as before: the second owner is not the founder, so he is not asked.
  "recover a Facebook post": { run: () => publisherPost({ action: "recover-facebook", evidence: "x".repeat(20), acceptDuplicateRisk: true }), others: ["owner"], did: /POSTED/, refused: "superAdmin" },
}
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as { error?: string; stepUp?: string; success?: boolean } })

/** Runs with the console held back, and returns what was logged as an error. */
async function quietly<T>(run: () => Promise<T>): Promise<{ out: T; errors: string[] }> {
  const saved = { warn: console.warn, error: console.error, info: console.info }
  const errors: string[] = []
  console.warn = console.info = () => {}
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "))
  try {
    return { out: await run(), errors }
  } finally {
    Object.assign(console, saved)
  }
}

// ── Everyone else ───────────────────────────────────────────────────────────────────────────────────────────────────

test("no one but the founder is asked for anything: each covered action goes through on their own role, and the step-up is never looked up", async () => {
  for (const [name, c] of Object.entries(COVERED))
    for (const person of c.others) {
      as(person)
      const { out, errors } = await quietly(async () => answer(await c.run()))
      assert.ok(out.status >= 200 && out.status < 300, `${person}: ${name}: ${out.status} ${out.body.error}`)
      assert.match(log.join("; "), c.did, `${person}: ${name}`)
      assert.equal(stepUpReads, 0, `${person}: ${name}`)
      assert.deepEqual(errors, [], `${person}: ${name}`)
    }
})

test("nobody else is held up when the step-up store is down", async () => {
  for (const [name, c] of Object.entries(COVERED)) {
    as(c.others[0])
    stepUpStoreDown = true
    const { out } = await quietly(async () => answer(await c.run()))
    assert.ok(out.status < 300, `${name}: ${out.status} ${out.body.error}`)
  }
})

test("a person the route refused before is refused the same way: by its own gate, with no mention of Touch ID", async () => {
  for (const [name, c] of Object.entries(COVERED)) {
    as(c.refused)
    const { out } = await quietly(async () => answer(await c.run()))
    assert.equal(out.status, 403, `${c.refused}: ${name}`)
    assert.equal(out.body.stepUp, undefined, name)
    assert.doesNotMatch(out.body.error ?? "", /Touch ID|founder only/i, name)
    assert.doesNotMatch(log.join(), /EMAIL|POSTED|write|add|delete/, name)
  }
})

test("no session is 401 on each", async () => {
  for (const [name, c] of Object.entries(COVERED)) {
    as(null)
    assert.equal((await quietly(async () => answer(await c.run()))).out.status, 401, name)
    assert.deepEqual(log, [], name)
  }
})

// ── The founder ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("the founder is asked for Touch ID on each, before anything is read, sent, posted or written", async () => {
  for (const [name, c] of Object.entries(COVERED)) {
    as("founder")
    const { out } = await quietly(async () => answer(await c.run()))
    assert.deepEqual(out, { status: 403, body: { error: "Confirm with Touch ID first", stepUp: "required" } }, name)
    assert.deepEqual(log, [], name)
  }
})

test("with a live step-up the founder's action goes through", async () => {
  for (const [name, c] of Object.entries(COVERED)) {
    as("founder", { steppedUp: true })
    const { out } = await quietly(async () => answer(await c.run()))
    assert.ok(out.status >= 200 && out.status < 300, `${name}: ${out.status} ${out.body.error}`)
    assert.match(log.join("; "), c.did, name)
  }
})

test("a step-up that has run out, or was made in another session, does not count: the founder is asked again and nothing is done", async () => {
  for (const [name, c] of Object.entries(COVERED))
    for (const steppedUp of ["expired", "another session"] as const) {
      as("founder", { steppedUp })
      const { out } = await quietly(async () => answer(await c.run()))
      assert.deepEqual(out, { status: 403, body: { error: "Confirm with Touch ID first", stepUp: "required" } }, `${name}: ${steppedUp}`)
      assert.deepEqual(log, [], `${name}: ${steppedUp}`)
    }
})

test("a step-up store that cannot be read refuses the founder with 503, and nothing is done", async () => {
  for (const [name, c] of Object.entries(COVERED)) {
    as("founder", { steppedUp: true })
    stepUpStoreDown = true
    const { out } = await quietly(async () => answer(await c.run()))
    assert.equal(out.status, 503, name)
    assert.deepEqual(log, [], name)
  }
})

test("the founder's address on a sign-in that did not verify it is refused, never taken for someone else, live step-up or not", async () => {
  for (const [name, c] of Object.entries(COVERED))
    for (const steppedUp of [false, true]) {
      as("founder", { verified: false, steppedUp })
      const { out } = await quietly(async () => answer(await c.run()))
      assert.equal(out.status, 403, name)
      assert.equal(out.body.stepUp, undefined, `${name}: Touch ID would not help`)
      assert.match(out.body.error ?? "", /Sign in again/, name)
      assert.deepEqual(log, [], name)
    }
})

test("with no founder configured everyone passes, and the log names the setting and no address", async () => {
  const saved = process.env.ADMIN_FOUNDER_EMAIL
  try {
    for (const value of [undefined, "", "not-an-address"]) {
      if (value === undefined) delete process.env.ADMIN_FOUNDER_EMAIL
      else process.env.ADMIN_FOUNDER_EMAIL = value
      for (const [name, c] of Object.entries(COVERED))
        for (const person of ["founder", c.others[0]] as const) {
          as(person)
          const { out, errors } = await quietly(async () => answer(await c.run()))
          assert.ok(out.status < 300, `${person}: ${name}: ${out.status} ${out.body.error}`)
          assert.equal(errors.length, 1, name)
          assert.match(errors[0], /ADMIN_FOUNDER_EMAIL holds no address/)
          assert.doesNotMatch(errors[0], /@|not-an-address/)
        }
    }
  } finally {
    process.env.ADMIN_FOUNDER_EMAIL = saved
  }
})

test("a setting that is partly wrong still asks the address it names, and logs the bad entry without its text", async () => {
  const saved = process.env.ADMIN_FOUNDER_EMAIL
  try {
    process.env.ADMIN_FOUNDER_EMAIL = `${PEOPLE.founder.email}, second@broken`
    const { run } = COVERED["send outreach"]
    as("founder")
    assert.equal((await quietly(async () => answer(await run()))).out.body.stepUp, "required")
    as("owner")
    const { out, errors } = await quietly(async () => answer(await run()))
    assert.ok(out.status < 300, `${out.status} ${out.body.error}`)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /ADMIN_FOUNDER_EMAIL holds an entry that is not an address \(2 entries, 1 valid\)/)
    assert.doesNotMatch(errors[0], /@|broken/)
  } finally {
    process.env.ADMIN_FOUNDER_EMAIL = saved
  }
})

test("the gate itself: no session is 401, whoever is configured", async () => {
  const { requireStepUpIfFounder } = await import("../founder-step-up-server")
  as(null)
  const { out } = await quietly(() => requireStepUpIfFounder("publish", "test", null))
  assert.deepEqual(out, { error: "Unauthorized", status: 401 })
})

// ── What never waits ────────────────────────────────────────────────────────────────────────────────────────────────

test("signing someone out everywhere, a deactivation and a profile edit ask the founder for nothing", async () => {
  for (const [body, wrote] of [
    [{ signOutEverywhere: true }, "sessions_valid_after"],
    [{ isActive: false }, "isActive"],
    [{ firstName: "Made", lastName: "Up", phone: "", squad: "build" }, "firstName,lastName,name,phone,squad"],
    [{ name: "Made Up" }, "name"],
  ] as const) {
    as("founder")
    const { out } = await quietly(async () => answer(await patchMember(body)))
    assert.equal(out.status, 200, JSON.stringify(body))
    assert.ok(log.includes(`write crm_team_members member ${wrote}`), log.join("; "))
    assert.equal(stepUpReads, 0)
  }
})

test("an edit that mixes in a role, an address or a reactivation waits, and so does any isActive that lets the person back in", async () => {
  for (const body of [
    { firstName: "Made", role: "full_admin" },
    { isActive: false, role: "full_admin" },
    { isActive: false, email: "moved.person@434media.com" },
    { phone: "", isActive: true },
    // Sign-in refuses only `false`, so each of these would let a deactivated person in.
    { isActive: null },
    { isActive: 0 },
    { isActive: "false" },
    // Not the sign-out the route runs (it tests for true), so the role would be written.
    { signOutEverywhere: "true", role: "full_admin" },
    { signOutEverywhere: 1, role: "full_admin" },
  ]) {
    as("founder")
    const { out } = await quietly(async () => answer(await patchMember(body)))
    assert.equal(out.body.stepUp, "required", JSON.stringify(body))
    assert.deepEqual(log, [], JSON.stringify(body))
  }
})

test("a sign out everywhere that also carries a role is not refused, and the role is not applied", async () => {
  as("founder")
  const { out } = await quietly(async () => answer(await patchMember({ signOutEverywhere: true, role: "crm_super_admin", email: "moved.person@434media.com", isActive: true })))
  assert.equal(out.status, 200)
  assert.deepEqual(log.filter((l) => l.startsWith("write")), ["write crm_team_members member sessions_valid_after"])
  const member = table("crm_team_members").get("member")!
  assert.equal(member.role, "crm_only")
  assert.equal(member.email, "made.up@434media.com")
})

test("drafting, pausing and stopping a sequence ask the founder for nothing", async () => {
  for (const [action, before, did] of [
    ["draft", undefined, /draft written/],
    ["pause", { ...PAUSED, status: "active" }, /write sequence paused/],
    ["stop", { ...PAUSED, status: "active" }, /write sequence stopped/],
  ] as const) {
    as("founder")
    sequence = before
    const { out } = await quietly(async () => answer(await sequencePost({ action })))
    assert.equal(out.status, 200, `${action}: ${out.body.error}`)
    assert.match(log.join("; "), did)
    assert.doesNotMatch(log.join(), /EMAIL/)
  }
})

test("approving and marking as posted ask nobody for anything: the editor and the founder alike", async () => {
  const waiting = contentPost({ id: "post-2", status: "needs_approval", create_format: "reels", social_platforms: ["tiktok"] })
  const shown = { "post-2": { fingerprint: FINGERPRINT, caption: "Caption.", date: "2026-12-01", platforms: ["tiktok"] } }
  for (const person of ["editor", "founder"] as const) {
    as(person)
    posts = [waiting]
    const row = (await quietly(async () => answer(await rowPost({ action: "approve", aiGenerated: false, shown })))).out
    assert.equal(row.status, 200, `${person}: ${row.body.error}`)
    assert.ok(log.includes("approve post-2"), log.join("; "))

    as(person)
    posts = [waiting]
    const { POST: decide } = await import("../../app/api/admin/crm/content-posts/[id]/decision/route")
    const decision = (await quietly(async () => answer(await decide(req("POST", { decision: "approved" }), params({ id: "post-2" }))))).out
    assert.equal(decision.status, 200, `${person}: ${decision.body.error}`)
    assert.ok(log.includes("write post approved"), log.join("; "))

    as(person)
    posts = [contentPost({})]
    const { POST: markPosted } = await import("../../app/api/admin/crm/content-posts/[id]/publish/route")
    const posted = (await quietly(async () => answer(await markPosted(req("POST", {}), params({ id: "post-1" }))))).out
    assert.equal(posted.status, 200, `${person}: ${posted.body.error}`)
    assert.ok(log.includes("write post posted"), log.join("; "))
    assert.doesNotMatch(log.join(), /POSTED/, "it records a post, it publishes nothing")
  }
})

test("the publisher's preparing, checking and recording actions never ask the founder", async () => {
  const prepare = { brand: "milcity", format: "still", captions: { instagram: "a", facebook: "a" }, placements: { instagram: "feed", facebook: "feed" }, instagramShareToFeed: false, aiGenerated: false, publicHostingApproved: true }
  for (const action of ["prepare", "reconcile", "manual-confirm", "confirm-stopped-run", "reset-preparation", "release-preparation"]) {
    as("founder")
    const { out } = await quietly(async () => answer(await publisherPost({ action, ...(action === "prepare" ? prepare : {}) })))
    assert.equal(out.body.stepUp, undefined, action)
    assert.equal(stepUpReads, 0, action)
    assert.notDeepEqual(log, [], `${action} got past the gate`)
    assert.doesNotMatch(log.join(), /POSTED/, action)
  }
})

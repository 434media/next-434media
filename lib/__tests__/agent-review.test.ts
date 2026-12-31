/**
 * Offline. The proof slice's PR 3: the founder-review queue and the console (lib/agent/review.ts), the decision with
 * its decision memory and ledger entry (lib/agent/review-server.ts decideApproval), and the founder guard on every new
 * route. One inquiry, one reply: "Write reply" sets the agent's draft aside before it sends (setAsideDraft), checked on
 * the real route handler too. The store is in memory; nothing is sent.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CRM_COLLECTIONS } from "../../types/crm-types"
import { FLAG_SHORT, REVIEW_WAIT_LIMIT_MS, shortFlag, costSummary, groupReasons, handoffWaits, reviewItem, runSummary, sortQueue, type StoredApproval } from "../agent/review"
import { DISMISS_DEFAULT_REASON, decideApproval, dismissSolicitation, setAsideDraft, type DismissDeps, type DismissedSender } from "../agent/review-server"
import { approvalIdFor, taskIdFor } from "../agent/intake"
import type { Activity } from "../../types/core-model"
import { SEND_APPROVALS_COLLECTION, TEST_SINK_RECIPIENTS, sendApprovedEmail } from "../agent/send-email"
import { applyStop, createTask, firestoreAgentDb, step, type AgentDb } from "../agent/ledger-server"
import { buildEntry, newTask, planStop, verifyChain, type AgentTask, type LedgerEntry, type TaskState } from "../agent/ledger"
import { parseControls } from "../agent/controls"
import { decide, draftApproval, type SendApproval } from "../send-approval"
import { QUEUES } from "../queue-age"
import { MemoryAgentDb } from "./helpers/agent-db"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"
import { stubModule } from "./helpers/stub-module"

const NOW = "2026-11-14T12:00:00.000Z"
const at = (ms = 0) => new Date(Date.parse(NOW) + ms).toISOString()
const SINK = TEST_SINK_RECIPIENTS[0]
const HOUR = 3_600_000

function approval(id: string, createdAt: string, over: Partial<StoredApproval> = {}): StoredApproval {
  const a = draftApproval({ id, path: "intake_reply", taskId: `task-${id}`, payload: { from: "434 Media <hello@send.434media.com>", to: [SINK], subject: `Subject ${id}`, text: "Thanks for writing." }, reviewReason: "First reply to a new contact", now: createdAt })
  return { ...a, routing: { outcome: "qualified" }, intake: { record: "record", nextOwner: "founder", due: "2026-11-17", returnCondition: "no reply" }, ...over }
}
const decided = (a: SendApproval, d: "approved" | "rejected", code: string, when: string, reason = `because ${code}`) =>
  decide(a, { decision: d, by: "founder", at: when, shownHash: a.hash, reasonCode: code, reason })

// ── The queue and the console, as data ──────────────────────────────────────────────────────────────────────────────
test("the queue shows waiting drafts first, oldest first, and marks one waiting past 24 hours as late", () => {
  const old = approval("a", at(-30 * HOUR))
  const fresh = approval("b", at(-1 * HOUR))
  const done = decided(approval("c", at(-2 * HOUR)), "rejected", "tone", at(-HOUR)) as StoredApproval
  const items = sortQueue([fresh, done, old].map((a) => reviewItem(a, NOW)))
  assert.deepEqual(items.map((i) => i.id), ["a", "b", "c"])
  assert.equal(items[0].late, true)
  assert.equal(items[1].late, false)
  assert.equal(items[2].status, "rejected")
  assert.equal(items[2].waitingMs, null)
  assert.equal(items[0].waitingMs, 30 * HOUR)
  assert.ok(30 * HOUR >= REVIEW_WAIT_LIMIT_MS)
  // What the founder sees is what is hashed and sent.
  assert.equal(items[0].text, old.payload.text)
  assert.equal(items[0].hash, old.hash)
})

test("reasons are grouped by the week; three repeats of one reason become a proposed rule, never 'other'", () => {
  const list: StoredApproval[] = []
  for (let n = 0; n < 3; n++) list.push(decided(approval(`t${n}`, at(-5 * HOUR)), "rejected", "tone", at(-4 * HOUR + n), `too formal ${n}`) as StoredApproval)
  for (let n = 0; n < 4; n++) list.push(decided(approval(`o${n}`, at(-5 * HOUR)), "rejected", "other", at(-4 * HOUR)) as StoredApproval)
  list.push(decided(approval("ok", at(-5 * HOUR)), "approved", "as-drafted", at(-4 * HOUR)) as StoredApproval)
  list.push(decided(approval("old", at(-9 * 24 * HOUR)), "rejected", "tone", at(-8 * 24 * HOUR)) as StoredApproval)
  list.push(approval("pending", at(-HOUR)))
  const groups = groupReasons(list, NOW)
  const tone = groups.find((g) => g.code === "tone")!
  assert.equal(tone.count, 3)
  assert.equal(tone.proposeRule, true)
  assert.deepEqual(tone.examples, ["too formal 2", "too formal 1", "too formal 0"])
  assert.equal(groups.find((g) => g.code === "other")!.proposeRule, false)
  assert.equal(groups.find((g) => g.code === "as-drafted")!.proposeRule, false)
})

function chain(taskId: string, steps: [LedgerEntry["kind"], number][]): LedgerEntry[] {
  let t = { id: taskId, seq: 0, head: "genesis" }
  return steps.map(([kind, ms]) => {
    const e = buildEntry(t, { kind, actor: "system" }, at(ms))
    t = { id: taskId, seq: e.seq, head: e.hash }
    return e
  })
}

test("handoff waits come from the ledger: arrival to draft, draft to decision, approval to sent", () => {
  const entries = [
    ...chain("t1", [["task_created", 0], ["run_started", 1000], ["draft_queued", 60_000], ["approved", 2 * HOUR], ["send_claimed", 2 * HOUR + 1], ["sent", 2 * HOUR + 3000]]),
    ...chain("t2", [["task_created", 0], ["draft_queued", 120_000], ["rejected", 6 * HOUR]]),
  ]
  const w = Object.fromEntries(handoffWaits(entries).map((x) => [x.handoff, x]))
  assert.deepEqual([w["arrival-to-draft"].samples, w["arrival-to-draft"].medianMs, w["arrival-to-draft"].maxMs], [2, 90_000, 120_000])
  assert.equal(w["draft-to-decision"].maxMs, 6 * HOUR - 120_000)
  assert.deepEqual([w["decision-to-send"].samples, w["decision-to-send"].medianMs], [1, 3000])
})

test("runs by state, failures with the ledger's reason, and cost by day, brand and task", () => {
  const t = (id: string, state: AgentTask["state"]) => ({ ...newTask({ id, property: "434", objective: "o", workflow: "w", budgetUsd: 1, lineage: { event: `e:${id}` }, now: NOW }), state })
  const tasks = [t("a", "sent"), t("b", "failed"), t("c", "needs_reconciliation"), t("d", "awaiting_review")]
  const entries = [...chain("b", [["task_created", 0], ["run_started", 1]]).map((e, n) => (n === 1 ? { ...e, reasonCode: "not-pinned" } : e))]
  const s = runSummary(tasks, entries)
  assert.deepEqual(s.byState, { sent: 1, failed: 1, needs_reconciliation: 1, awaiting_review: 1 })
  assert.deepEqual(s.failures.map((f) => [f.taskId, f.reasonCode]).sort(), [["b", "not-pinned"], ["c", undefined]])
  const c = costSummary([
    { at: "2026-11-13T10:00:00Z", task: "a", property: "434", usd: 0.01 },
    { at: "2026-11-14T10:00:00Z", task: "a", property: "434", usd: 0.02 },
    { at: "2026-11-14T11:00:00Z", task: "untracked", usd: 0.005 },
  ])
  assert.equal(Math.round(c.totalUsd * 1000), 35)
  assert.deepEqual(c.byDay.map((r) => r.key), ["2026-11-14", "2026-11-13"])
  assert.deepEqual([c.byTask[0].key, c.byTask[0].calls, Math.round(c.byTask[0].usd * 1000)], ["a", 2, 30])
  assert.equal(c.byProperty.find((r) => r.key === "(none)")!.calls, 1)
})

test("the watchdog watches the review queue (24 hours) and tasks that never started (1 hour)", () => {
  const review = QUEUES.find((q) => q.name === "agent-review")!
  assert.deepEqual([review.collection, review.where, review.limitMs], ["agent_tasks", { field: "state", equals: "awaiting_review" }, 24 * HOUR])
  assert.equal(QUEUES.find((q) => q.name === "agent-tasks-queued")!.limitMs, HOUR)
})

// ── The decision ────────────────────────────────────────────────────────────────────────────────────────────────────
async function drafted() {
  const db = new MemoryAgentDb()
  const a = approval("1", NOW)
  await createTask(db, newTask({ id: a.taskId, property: "434", objective: "intake-reply", workflow: "w", budgetUsd: 1, lineage: { event: "contact_forms:f1" }, now: NOW }), "system", NOW)
  await step(db, { taskId: a.taskId, at: at(1), decide: () => ({ fields: { kind: "run_started", actor: "system" }, to: "running" }) })
  await step(db, { taskId: a.taskId, at: at(2), decide: () => ({ fields: { kind: "draft_queued", actor: "system", refs: { approval: a.id }, hashes: { draft: a.hash } }, to: "awaiting_review", write: (tx) => tx.createDoc(SEND_APPROVALS_COLLECTION, a.id, a) }) })
  return { db, a }
}

test("approving records the decision on the shown hash, a decision-memory record and the ledger entry, together; then it sends once", async () => {
  const { db, a } = await drafted()
  const out = await decideApproval({ approvalId: a.id, decision: "approved", shownHash: a.hash, reasonCode: "proof-run", reason: "Proof run: reads right." }, at(HOUR), db)
  assert.equal(out.approval?.reasonCode, "proof-run")
  assert.deepEqual(out.routing, a.routing)
  const memory = db.get<{ subject: { kind: string; id: string }; chosen: string; why: string; by: string; task_id: string }>(CRM_COLLECTIONS.DECISIONS, `dec-${a.id}`)!
  assert.equal(memory.subject.kind, "contact")
  assert.match(memory.subject.id, /^[a-f0-9]{64}$/)
  assert.match(memory.chosen, /Approved the intake reply \(routing: qualified\)/)
  assert.equal(memory.why, "Proof run: reads right.")
  assert.equal(memory.by, "founder")
  const last = db.entries(a.taskId).at(-1)!
  assert.deepEqual([last.kind, last.actor, last.reasonCode, last.refs?.decision], ["approved", "founder", "proof-run", `dec-${a.id}`])
  assert.ok(!JSON.stringify(db.entries(a.taskId)).includes("reads right"))
  assert.equal(db.task(a.taskId)!.state, "approved")
  // A second decision is refused.
  await assert.rejects(decideApproval({ approvalId: a.id, decision: "rejected", shownHash: a.hash, reasonCode: "tone", reason: "no" }, at(HOUR + 1), db), /already has a decision/)
  // And the approval sends through every control, once.
  const sends: string[] = []
  const deps = { db, controls: async () => parseControls({ stopped: false, sends: { intake_reply: true } }), dispatch: async (_p: unknown, key: string) => (sends.push(key), { messageId: "re_1" }), now: () => at(2 * HOUR), runId: "run-x", actor: "founder" }
  assert.equal((await sendApprovedEmail(a.id, deps)).sent, true)
  assert.equal((await sendApprovedEmail(a.id, { ...deps, runId: "run-y" })).sent, false)
  assert.equal(sends.length, 1)
  assert.deepEqual(verifyChain(db.entries(a.taskId)), { ok: true })
})

test("a decision is refused without a listed reason, without words, on a changed draft, or on a cancelled task", async () => {
  {
    const { db, a } = await drafted()
    await assert.rejects(decideApproval({ approvalId: a.id, decision: "approved", shownHash: a.hash, reasonCode: "tone", reason: "x" }, at(HOUR), db), /Pick a reason/)
    await assert.rejects(decideApproval({ approvalId: a.id, decision: "rejected", shownHash: a.hash, reasonCode: "tone", reason: "   " }, at(HOUR), db), /reason is required/)
    await assert.rejects(decideApproval({ approvalId: a.id, decision: "approved", shownHash: "0".repeat(64), reasonCode: "as-drafted", reason: "ok" }, at(HOUR), db), /changed since it was shown/)
    assert.equal(db.col(CRM_COLLECTIONS.DECISIONS).size, 0)
    assert.equal(db.task(a.taskId)!.state, "awaiting_review")
  }
  {
    const { db, a } = await drafted()
    await step(db, { taskId: a.taskId, at: at(3), decide: () => ({ fields: { kind: "cancelled", actor: "founder" }, to: "cancelled" }) })
    await assert.rejects(decideApproval({ approvalId: a.id, decision: "approved", shownHash: a.hash, reasonCode: "as-drafted", reason: "ok" }, at(HOUR), db), /cancelled/)
  }
})

test("a rejection is recorded with its reason and a look-again note, and the draft never sends", async () => {
  const { db, a } = await drafted()
  await decideApproval({ approvalId: a.id, decision: "rejected", shownHash: a.hash, reasonCode: "routing", reason: "This belongs with the partner." }, at(HOUR), db)
  assert.equal(db.task(a.taskId)!.state, "rejected")
  assert.ok(db.get<{ revisit_when?: string }>(CRM_COLLECTIONS.DECISIONS, `dec-${a.id}`)!.revisit_when)
  const r = await sendApprovedEmail(a.id, { db, controls: async () => parseControls({ stopped: false, sends: { intake_reply: true } }), dispatch: async () => ({ messageId: "x" }), now: () => at(2 * HOUR), runId: "r", actor: "founder" })
  assert.equal(r.sent, false)
})

// ── The owner's instruction (founder, 2026-11-30: "his instruction is the approval"; Ask panel slice decision C) ──────
test("the owner's click reaches a real recipient with the path's flag off; Stop all and suppression still refuse; unattended stays on the sink", async () => {
  const real = async () => {
    const db = new MemoryAgentDb()
    const fixed = draftApproval({ id: "r", path: "intake_reply", taskId: "task-r", payload: { from: "434 Media <hello@send.434media.com>", to: ["Jamie <jamie@example.com>"], subject: "Re: your note", text: "Thanks for writing." }, reviewReason: "First reply", now: NOW })
    await createTask(db, newTask({ id: fixed.taskId, property: "434", objective: "intake-reply", workflow: "w", budgetUsd: 1, lineage: { event: "contact_forms:f2" }, now: NOW }), "system", NOW)
    await step(db, { taskId: fixed.taskId, at: at(1), decide: () => ({ fields: { kind: "run_started", actor: "system" }, to: "running" }) })
    await step(db, { taskId: fixed.taskId, at: at(2), decide: () => ({ fields: { kind: "draft_queued", actor: "system", refs: { approval: fixed.id }, hashes: { draft: fixed.hash } }, to: "awaiting_review", write: (tx) => tx.createDoc(SEND_APPROVALS_COLLECTION, fixed.id, { ...fixed, routing: { outcome: "qualified" } }) }) })
    await decideApproval({ approvalId: fixed.id, decision: "approved", shownHash: fixed.hash, reasonCode: "as-drafted", reason: "Sent on the owner's click" }, at(HOUR), db)
    return { db, id: fixed.id }
  }
  const sent: string[][] = []
  const base = (db: MemoryAgentDb, stopped: boolean, flag: boolean) => ({ db, controls: async () => parseControls({ stopped, sends: { intake_reply: flag } }), dispatch: async (p: { to: string[] }) => (sent.push(p.to), { messageId: "m1" }), now: () => at(2 * HOUR), runId: "run-o", actor: "founder" })
  {
    const { db, id } = await real()
    assert.equal((await sendApprovedEmail(id, base(db, false, false))).sent, false, "unattended, flag off: refused")
    const unattended = await sendApprovedEmail(id, { ...base(db, false, true), runId: "run-u" })
    assert.equal(!unattended.sent && unattended.code, "recipient-not-allowed", "unattended: the sink only")
  }
  {
    const { db, id } = await real()
    const r = await sendApprovedEmail(id, { ...base(db, true, true), instructed: true })
    assert.equal(!r.sent && r.code, "sends-stopped", "Stop all blocks even his click")
  }
  {
    const { db, id } = await real()
    const r = await sendApprovedEmail(id, { ...base(db, false, false), instructed: true, suppressed: async (x) => x === "jamie@example.com" })
    assert.equal(!r.sent && r.code, "recipient-suppressed")
  }
  {
    const { db, id } = await real()
    const r = await sendApprovedEmail(id, { ...base(db, false, false), instructed: true, suppressed: async () => false })
    assert.equal(r.sent, true, "his click sends with the flag off, to the real recipient")
    assert.deepEqual(sent.at(-1), ["Jamie <jamie@example.com>"])
  }
})

// ── The guard ───────────────────────────────────────────────────────────────────────────────────────────────────────
test("every queue, switch, pin and exam route runs the founder guard first, and the page does too", () => {
  const root = join(__dirname, "..", "..")
  const routes = [
    "app/api/admin/review/route.ts",
    "app/api/admin/review/[id]/route.ts",
    "app/api/admin/review/waiting/route.ts",
    "app/api/admin/review/dismiss/route.ts",
    "app/api/admin/review/[id]/send/route.ts",
    "app/api/admin/agent/controls/route.ts",
    "app/api/admin/agent/skills/pin/route.ts",
    "app/api/admin/engine/exam/route.ts",
  ]
  for (const r of routes) {
    const src = readFileSync(join(root, r), "utf8")
    const handlers = [...src.matchAll(/export async function (GET|POST|PATCH)/g)].length
    const guarded = [...src.matchAll(/export async function (?:GET|POST|PATCH)\([^)]*\)\s*\{\n\s*const auth = await requireFounder\(/g)].length
    assert.ok(handlers > 0 && handlers === guarded, `${r}: every handler starts with requireFounder`)
  }
  // The console's page (the Agents page, 2026-11-16) is guarded before it renders; /admin/review is now the
  // "Waiting on you" view on the People page, whose drafts load from the founder-only routes above.
  const page = readFileSync(join(root, "app/admin/agents/page.tsx"), "utf8")
  assert.match(page, /founderPageAccess\("\/admin\/agents"\)/)
  assert.match(page, /forbidden\(\)/)
  assert.match(readFileSync(join(root, "app/admin/review/page.tsx"), "utf8"), /redirect\("\/admin\/todo"\)/)
})

// ── The flag, short (founder, 2026-11-19) ───────────────────────────────────────────────────────────────────────────
test("a flag shows its first sentence, at most 160 characters, with the rest one tap away", () => {
  assert.deepEqual(shortFlag("Agency asks for white-label work; decide whether to waive credit."), { short: "Agency asks for white-label work; decide whether to waive credit.", truncated: false })
  const long = "Online Marketing Gurus offers a referral partnership; decide whether to answer. They describe commissions, a portfolio of clients and a long pitch about results."
  assert.deepEqual(shortFlag(long), { short: "Online Marketing Gurus offers a referral partnership; decide whether to answer.", truncated: true })
  const run = shortFlag("word ".repeat(80))
  assert.ok(run.truncated && run.short.length <= FLAG_SHORT + 1 && run.short.endsWith("…"))
})

// ── Dismiss: spam or solicitation (founder, 2026-11-19) ─────────────────────────────────────────────────────────────
const ARRIVAL = (over: Partial<Activity> = {}) =>
  ({ id: "contact_forms:f1", type: "form", source: "website_form", occurred_at: NOW, contact: { name: "Pat Vendor", email: "Pat@Gurus.example", company: "Gurus" }, triaged: false, ...over }) as unknown as Activity

function dismissDeps(activity: Activity | null, fail: Partial<Record<keyof DismissDeps, boolean>> = {}) {
  const calls = { triaged: [] as string[], spam: [] as string[], senders: [] as DismissedSender[], decisions: [] as { id: string; chosen: string }[] }
  const boom = (k: keyof DismissDeps) => { if (fail[k]) throw new Error(`${k} down`) }
  const deps: DismissDeps = {
    activity: async () => activity,
    triage: async (a) => (boom("triage"), void calls.triaged.push(a.id)),
    markSpam: async (id) => (boom("markSpam"), void calls.spam.push(id)),
    recordSender: async (row) => (boom("recordSender"), void calls.senders.push(row)),
    recordDecision: async (m) => (boom("recordDecision"), void calls.decisions.push(m)),
  }
  return { deps, calls }
}

test("dismissing a draft rejects it as a solicitation, sends nothing, marks the submission spam, records the sender and closes the arrival", async () => {
  const { db, a: plain } = await drafted()
  const a = { ...plain, arrival: { formId: "f1", receivedAt: NOW } }
  await step(db, { taskId: a.taskId, at: at(3), decide: () => ({ fields: { kind: "draft_queued", actor: "system", refs: { approval: a.id } }, write: (tx) => tx.setDoc(SEND_APPROVALS_COLLECTION, a.id, a) }) })
  const { deps, calls } = dismissDeps(ARRIVAL())
  const out = await dismissSolicitation({ activityId: "contact_forms:f1", approvalId: a.id, shownHash: a.hash, actor: "founder@example.test" }, deps, at(HOUR), db)
  assert.deepEqual(out, { dismissed: true, activityId: "contact_forms:f1", draftRejected: true, leftInbox: true, warnings: [] })
  const stored = db.get<StoredApproval>(SEND_APPROVALS_COLLECTION, a.id)!
  assert.equal(stored.rejection?.reasonCode, "solicitation")
  assert.equal(stored.rejection?.reason, DISMISS_DEFAULT_REASON)
  assert.equal(db.task(a.taskId)!.state, "rejected")
  assert.match(db.get<{ chosen: string }>(CRM_COLLECTIONS.DECISIONS, `dec-${a.id}`)!.chosen, /Dismissed the arrival as spam or a solicitation; no reply/)
  assert.deepEqual(calls.spam, ["f1"])
  assert.deepEqual(calls.senders.map((r) => [r.email, r.domain, r.formId]), [["pat@gurus.example", "gurus.example", "f1"]])
  assert.deepEqual(calls.triaged, ["contact_forms:f1"])
  assert.equal(calls.decisions.length, 0, "the rejection wrote the decision memory")
  // Nothing sends: the rejected draft is refused by the send path.
  const r = await sendApprovedEmail(a.id, { db, controls: async () => parseControls({ stopped: false, sends: { intake_reply: true } }), dispatch: async () => ({ messageId: "x" }), now: () => at(2 * HOUR), runId: "r", actor: "founder" })
  assert.equal(r.sent, false)
})

test("dismissing an arrival held with no draft records the decision; a free-mail sender is recorded without a domain", async () => {
  const db = new MemoryAgentDb()
  const { deps, calls } = dismissDeps(ARRIVAL({ contact: { email: "x@gmail.com" } } as Partial<Activity>))
  const out = await dismissSolicitation({ activityId: "contact_forms:f1", reason: "SEO pitch", actor: "founder@example.test" }, deps, at(HOUR), db)
  assert.equal(out.draftRejected, false)
  assert.deepEqual(calls.decisions.map((d) => [d.id, d.chosen]), [["dec-dismiss-f1", "Dismissed the arrival as spam or a solicitation; no reply was sent"]])
  assert.deepEqual(calls.senders.map((r) => [r.email, r.domain]), [["x@gmail.com", ""]])
  assert.deepEqual(calls.spam, ["f1"])
  assert.deepEqual(calls.triaged, ["contact_forms:f1"])
})

test("a dismissal is refused for another kind of arrival, a draft for a different arrival, or a changed draft; a later step that fails is a warning", async () => {
  const { db, a: plain } = await drafted()
  const a = { ...plain, arrival: { formId: "other", receivedAt: NOW } }
  await step(db, { taskId: a.taskId, at: at(3), decide: () => ({ fields: { kind: "draft_queued", actor: "system", refs: { approval: a.id } }, write: (tx) => tx.setDoc(SEND_APPROVALS_COLLECTION, a.id, a) }) })
  await assert.rejects(dismissSolicitation({ activityId: "phone:1", actor: "f" }, dismissDeps(ARRIVAL()).deps, at(HOUR), db), /website-form arrival/)
  await assert.rejects(dismissSolicitation({ activityId: "contact_forms:f1", approvalId: a.id, shownHash: a.hash, actor: "f" }, dismissDeps(ARRIVAL()).deps, at(HOUR), db), /different arrival/)
  await assert.rejects(dismissSolicitation({ activityId: "contact_forms:other", approvalId: a.id, shownHash: "0".repeat(64), actor: "f" }, dismissDeps(ARRIVAL({ id: "contact_forms:other" } as Partial<Activity>)).deps, at(HOUR), db), /changed since it was shown/)
  await assert.rejects(dismissSolicitation({ activityId: "contact_forms:f9", actor: "f" }, dismissDeps(null).deps, at(HOUR), db), /not in the inbox/)
  const { deps, calls } = dismissDeps(ARRIVAL(), { markSpam: true, triage: true })
  const out = await dismissSolicitation({ activityId: "contact_forms:f1", actor: "f" }, deps, at(HOUR), new MemoryAgentDb())
  assert.equal(out.leftInbox, false)
  assert.equal(out.warnings.length, 2)
  assert.equal(calls.senders.length, 1, "the sender is still recorded")
})

// ── One inquiry, one reply ──────────────────────────────────────────────────────────────────────────────────────────
const FORM = "form1"
const TASK = taskIdFor(FORM)
const DRAFT = approvalIdFor(TASK)
const DRAFT_TEXT = "The agent's own words."
const MEMBER = "member:tm-1"

/** The intake task for FORM and, once it is written, its draft: made as lib/agent/intake.ts makes them, up to `state`. */
async function intake(db: AgentDb, state: "queued" | "running" | "awaiting_review" | "approved", now = NOW) {
  await createTask(db, newTask({ id: TASK, property: "434", objective: "intake-reply", workflow: "w", budgetUsd: 1, lineage: { event: `contact_forms:${FORM}` }, now }), "system", now)
  if (state === "queued") return null
  await step(db, { taskId: TASK, at: now, decide: () => ({ fields: { kind: "run_started", actor: "system" }, to: "running" }) })
  if (state === "running") return null
  const a: StoredApproval = {
    ...draftApproval({ id: DRAFT, path: "intake_reply", taskId: TASK, payload: { from: "434 Media <hello@send.434media.com>", to: ["pat@example.com"], subject: "Re: your note", text: DRAFT_TEXT }, reviewReason: "First reply", now }),
    routing: { outcome: "qualified" },
    arrival: { formId: FORM, receivedAt: now },
  }
  await step(db, { taskId: TASK, at: now, decide: () => ({ fields: { kind: "draft_queued", actor: "system", refs: { approval: a.id }, hashes: { draft: a.hash } }, to: "awaiting_review", write: (tx) => tx.createDoc(SEND_APPROVALS_COLLECTION, a.id, a) }) })
  if (state === "approved") await approve(db, a, now)
  return a
}
const approve = (db: AgentDb, a: SendApproval, when = at(HOUR)) => decideApproval({ approvalId: a.id, decision: "approved", shownHash: a.hash, reasonCode: "as-drafted", reason: "Right as drafted" }, when, db)
/** The founder's own click, with every control open: what would send if anything could. */
function click(db: AgentDb, over: { dispatch?: () => Promise<{ messageId: string }>; runId?: string } = {}) {
  const went: string[] = []
  const run = () => sendApprovedEmail(DRAFT, { db, instructed: true, suppressed: async () => false, controls: async () => parseControls({ stopped: false }), dispatch: over.dispatch ?? (async (p) => (went.push(p.text), { messageId: "m1" })), now: () => at(2 * HOUR), runId: over.runId ?? "run-c", actor: "founder" })
  return { went, run }
}
const stateOf = async (db: AgentDb) => (await db.run((tx) => tx.getTask(TASK)))!.state

test("a hand-written reply sets a waiting draft aside: rejected, by whoever wrote it, and never approved or sent after", async () => {
  const db = new MemoryAgentDb()
  const a = (await intake(db, "awaiting_review"))!
  assert.equal(await setAsideDraft(FORM, MEMBER, at(HOUR), db), true)
  const stored = db.get<StoredApproval>(SEND_APPROVALS_COLLECTION, DRAFT)!
  assert.deepEqual([stored.rejection?.by, stored.rejection?.reasonCode], [MEMBER, "handle-myself"])
  // Not "pending" any more, so the founder's list shows the arrival again, with Write reply on it (waitingRows).
  assert.equal(reviewItem(stored, at(HOUR), db.task(TASK)).status, "rejected")
  const last = db.entries(TASK).at(-1)!
  assert.deepEqual([last.kind, last.actor, last.reasonCode, last.refs?.approval, db.task(TASK)!.state], ["rejected", MEMBER, "handle-myself", DRAFT, "rejected"])
  await assert.rejects(approve(db, a), /already has a decision/)
  const c = click(db)
  assert.equal((await c.run()).sent, false)
  assert.deepEqual(c.went, [])
  // Trying the reply again finds it already set aside and writes nothing more.
  const entries = db.entries(TASK).length
  assert.equal(await setAsideDraft(FORM, MEMBER, at(2 * HOUR), db), true)
  assert.equal(db.entries(TASK).length, entries)
  assert.deepEqual(verifyChain(db.entries(TASK)), { ok: true })
})

test("a draft approved but not sent, an expired one and one still being written are set aside too", async () => {
  for (const state of ["approved", "awaiting_review", "running", "queued"] as const) {
    const db = new MemoryAgentDb()
    await intake(db, state)
    // The waiting one is past its 72 hours here.
    assert.equal(await setAsideDraft(FORM, "founder", at(state === "awaiting_review" ? 80 * HOUR : HOUR), db), true, state)
    const last = db.entries(TASK).at(-1)!
    assert.deepEqual([last.kind, last.actor, last.reasonCode, db.task(TASK)!.state, db.task(TASK)!.cancelled], ["cancelled", "founder", "handle-myself", "cancelled", true], state)
    if (state === "approved") {
      const c = click(db)
      assert.equal((await c.run()).sent, false)
      assert.deepEqual(c.went, [])
    }
    // The run that was writing it cannot put its draft in the queue afterwards.
    if (state === "running") await assert.rejects(step(db, { taskId: TASK, at: at(2 * HOUR), decide: () => ({ fields: { kind: "draft_queued", actor: "system" }, to: "awaiting_review" }) }), /cannot move from cancelled/)
  }
})

test("the hand-written reply is refused once the draft is being sent, was sent, or may have been; otherwise it may go", async () => {
  const after = async (make: (db: MemoryAgentDb) => Promise<unknown>) => {
    const db = new MemoryAgentDb()
    await intake(db, "approved")
    await make(db)
    const before = db.entries(TASK).length
    const answer = await setAsideDraft(FORM, MEMBER, at(3 * HOUR), db)
    assert.equal(db.entries(TASK).length, before, "nothing is changed")
    return [db.task(TASK)!.state, answer]
  }
  assert.deepEqual(await after((db) => click(db).run()), ["sent", false])
  assert.deepEqual(await after((db) => click(db, { dispatch: async () => { throw new Error("timeout") } }).run()), ["needs_reconciliation", false])
  // Claimed, with the provider not called yet.
  assert.deepEqual(await after((db) => step(db, { taskId: TASK, at: at(2 * HOUR), decide: () => ({ fields: { kind: "send_claimed", actor: "founder" }, to: "sending" }) })), ["sending", false])
  // A stop cancelled it, or stopped it before it went: nothing went, so the person can still be answered.
  assert.deepEqual(await after((db) => applyStop(db, planStop([db.task(TASK)!]), "founder", () => at(2 * HOUR))), ["cancelled", true])
  assert.deepEqual(await after((db) => step(db, { taskId: TASK, at: at(2 * HOUR), decide: () => ({ fields: { kind: "kill_blocked", actor: "founder" }, to: "failed" }) })), ["failed", true])
  assert.equal(await setAsideDraft("no-draft", MEMBER, NOW, new MemoryAgentDb()), true, "an inquiry the agent never took up")
})

test("the draft's send and the hand-written reply at the same moment: only one of them may go", async () => {
  for (const first of ["draft", "hand"] as const) {
    const db = new MemoryAgentDb()
    await intake(db, "approved")
    const c = click(db)
    const hand = () => setAsideDraft(FORM, MEMBER, at(2 * HOUR), db).catch(() => false)
    const [sent, may] = first === "draft" ? await Promise.all([c.run(), hand()]) : await Promise.all([hand(), c.run()]).then(([h, s]) => [s, h] as const)
    assert.notEqual(sent.sent, may, `${first} first: draft sent ${sent.sent}, hand-written allowed ${may}`)
    assert.equal(c.went.length, sent.sent ? 1 : 0)
  }
})

test("approving is refused once the inquiry was answered or closed; rejecting the leftover draft still works", async () => {
  const marks: [string, string, object][] = [
    [CRM_COLLECTIONS.ACTIVITY_TRIAGE, `contact_forms:${FORM}`, { decision: "save" }],
    ["submission_states", `contact_forms:${FORM}`, { state: "replied" }],
    ["contact_forms", FORM, { promotedLeadId: "lead-1" }],
  ]
  for (const [collection, id, data] of marks) {
    const db = new MemoryAgentDb()
    const a = (await intake(db, "awaiting_review"))!
    db.col(collection).set(id, data)
    await assert.rejects(approve(db, a), /already answered or closed/, collection)
    assert.equal(db.task(TASK)!.state, "awaiting_review")
    assert.equal(db.col(CRM_COLLECTIONS.DECISIONS).size, 0)
    await decideApproval({ approvalId: DRAFT, decision: "rejected", shownHash: a.hash, reasonCode: "handle-myself", reason: "Answered already" }, at(HOUR), db)
    assert.equal(db.task(TASK)!.state, "rejected")
  }
  const db = new MemoryAgentDb()
  const a = (await intake(db, "awaiting_review"))!
  db.col("submission_states").set(`contact_forms:${FORM}`, { state: "new" })
  db.col("contact_forms").set(FORM, { email: "pat@example.com" })
  assert.ok((await approve(db, a)).approval, "an open inquiry's draft is approved as before")
})

// The real "Write reply" and Ask Send card handlers, on an in-memory Firestore. Only the signed-in session, the founder's
// Touch ID and Resend are stood in for.
const firestore = installMemoryFirestore(require)
const mail = { sent: [] as string[], fail: false }
const MATE = { email: "mate@example.test", name: "Sam Mate", role: "full_admin", emailVerified: true }
let session = MATE
process.env.ADMIN_FOUNDER_EMAIL = "founder@example.test"
// Stop all is read only in Production, and anywhere else is always on.
process.env.VERCEL_ENV = "production"
stubModule(require.resolve("../auth"), {
  __esModule: true,
  getSession: async () => session,
  requireSendCapable: async () => ({ session }),
  hasFullAdmin: async () => true,
  isCrmSuperAdmin: async () => false,
  canAccessSection: () => true,
})
stubModule(require.resolve("../founder-step-up-server"), { __esModule: true, requireFounderStepUp: async () => ({ ok: true }) })
stubModule(require.resolve("../resend"), {
  __esModule: true,
  RESEND_DOMAIN: "send.example.test",
  OUTREACH_FROM: "434 Media <hello@send.example.test>",
  assertVerifiedSender: () => {},
  getResend: () => ({ emails: { send: async (p: { text: string }) => (mail.fail ? { data: null, error: { message: "the service is down" } } : (mail.sent.push(p.text), { data: { id: `re_${mail.sent.length}` }, error: null })) } }),
})

const stopAll = (store: MemoryFirestore, stopped: unknown) => store.collection("crm_meta").doc("agent_controls").set({ stopped })

/** An open inquiry from Pat and a teammate on the roster; `write` presses Send in Write reply. */
async function inbox() {
  const store = firestore.reset()
  session = MATE
  mail.sent = []
  mail.fail = false
  await store.collection("contact_forms").doc(FORM).set({ firstName: "Pat", lastName: "Doe", email: "pat@example.com", company: "", message: "Hello", source: "434Media", created_at: new Date().toISOString() })
  await store.collection("crm_team_members").doc("tm-1").set({ email: MATE.email, isActive: true })
  await stopAll(store, false)
  const { POST } = await import("../../app/api/admin/contact-forms/[id]/reply/route")
  const write = async () => {
    const res = await POST(new Request("https://admin.example.test/", { method: "POST", body: JSON.stringify({ to: "pat@example.com", subject: "Hello", body: "By hand." }) }) as never, { params: Promise.resolve({ id: FORM }) })
    return { status: res.status, body: (await res.json()) as { error?: string; success?: boolean } }
  }
  return { store, db: firestoreAgentDb(), write }
}
const draftIn = (store: MemoryFirestore) => store.all(SEND_APPROVALS_COLLECTION).get(DRAFT) as unknown as StoredApproval
/** What someone who cannot see drafts must never be shown. */
const neutral = (body: object) => assert.ok(!JSON.stringify(body).includes(DRAFT_TEXT))

test("Write reply sends once, and the agent's draft for the same inquiry can no longer be approved or sent", async () => {
  const { store, db, write } = await inbox()
  const a = (await intake(db, "awaiting_review", new Date().toISOString()))!
  const r = await write()
  assert.equal(r.status, 200, JSON.stringify(r.body))
  neutral(r.body)
  assert.equal(draftIn(store).rejection?.by, MEMBER)
  await assert.rejects(approve(db, a, new Date().toISOString()), /ApprovalBlocked|already/)
  const c = click(db)
  assert.equal((await c.run()).sent, false)
  assert.deepEqual([mail.sent, c.went], [["By hand."], []])
})

test("Write reply sends nothing when the agent's reply went, or may have, and does not say there was a draft", async () => {
  for (const state of ["sending", "needs_reconciliation", "sent"] satisfies TaskState[]) {
    const { db, write } = await inbox()
    await intake(db, "approved", new Date().toISOString())
    await step(db, { taskId: TASK, at: new Date().toISOString(), decide: () => ({ fields: { kind: "send_claimed", actor: "founder" }, to: "sending" }) })
    if (state !== "sending") await step(db, { taskId: TASK, at: new Date().toISOString(), decide: () => ({ fields: { kind: "reconciled", actor: "founder" }, to: state }) })
    const r = await write()
    assert.equal(r.status, 409, state)
    assert.match(r.body.error!, /^Not sent: a reply to this inquiry has already gone, or may have/)
    assert.doesNotMatch(r.body.error!, /draft/i)
    neutral(r.body)
    assert.deepEqual(mail.sent, [])
    assert.equal(await stateOf(db), state)
  }
})

test("a hand-written reply that fails says so, leaves the draft unsendable, and can be tried again", async () => {
  const { store, db, write } = await inbox()
  await intake(db, "awaiting_review", new Date().toISOString())
  mail.fail = true
  const r = await write()
  assert.equal(r.status, 502)
  assert.match(r.body.error!, /not confirmed as sent \(the service is down\).*still in the inbox.*try again/)
  neutral(r.body)
  assert.equal(store.all(CRM_COLLECTIONS.ACTIVITY_TRIAGE).size, 0, "the inquiry is still open")
  assert.equal((await click(db).run()).sent, false)
  mail.fail = false
  assert.equal((await write()).status, 200)
  assert.deepEqual(mail.sent, ["By hand."])
})

test("Write reply sends nothing when the draft cannot be set aside", async () => {
  const { store, db, write } = await inbox()
  await intake(db, "awaiting_review", new Date().toISOString())
  store.failAt = store.writes + 1
  const r = await write()
  assert.deepEqual([r.status, mail.sent], [503, []])
  neutral(r.body)
  assert.equal(await stateOf(db), "awaiting_review", "nothing half done")
  assert.equal((await write()).status, 200, "and the next try works")
})

/** The founder's click on Ask's Send card for this draft, through the real route. */
async function askSend(store: MemoryFirestore, db: AgentDb, a: SendApproval) {
  session = { ...MATE, email: "founder@example.test", name: "The Founder" }
  await store.collection("crm_meta").doc("agent_controls").set({ stopped: false, ask: true })
  const now = new Date().toISOString()
  await createTask(db, newTask({ id: "ask-t1", property: "434", objective: "ask", workflow: "w", budgetUsd: 1, lineage: { event: "ask:t1" }, requestedBy: "founder", now }), "founder", now)
  const { POST } = await import("../../app/api/admin/ask/send/route")
  const res = await POST(new Request("https://admin.example.test/", { method: "POST", body: JSON.stringify({ taskId: "ask-t1", approvalId: a.id, hash: a.hash }) }))
  return { status: res.status, body: (await res.json()) as { error?: string; sent?: { sent: boolean } } }
}

test("Ask's Send card still sends as before: a draft with no website inquiry behind it, and one for an open inquiry", async () => {
  // No website inquiry: the three marks that close one are never even looked at.
  {
    const { store, db } = await inbox()
    const now = new Date().toISOString()
    const a = draftApproval({ id: "ap-other", path: "intake_reply", taskId: "other", payload: { from: "434 Media <hello@send.example.test>", to: ["lee@example.com"], subject: "Hello", text: "Another draft." }, reviewReason: "First reply", now })
    await createTask(db, newTask({ id: "other", property: "434", objective: "other", workflow: "w", budgetUsd: 1, lineage: { event: "other:1" }, now }), "system", now)
    await step(db, { taskId: "other", at: now, decide: () => ({ fields: { kind: "run_started", actor: "system" }, to: "running" }) })
    await step(db, { taskId: "other", at: now, decide: () => ({ fields: { kind: "draft_queued", actor: "system" }, to: "awaiting_review", write: (tx) => tx.createDoc(SEND_APPROVALS_COLLECTION, a.id, a) }) })
    const looked: string[] = []
    const collection = store.collection.bind(store)
    store.collection = (path) => (looked.push(path), collection(path))
    const r = await askSend(store, db, a)
    assert.deepEqual([r.status, r.body.sent?.sent, mail.sent], [200, true, ["Another draft."]], JSON.stringify(r.body))
    assert.deepEqual(looked.filter((c) => [CRM_COLLECTIONS.ACTIVITY_TRIAGE, "submission_states", "contact_forms"].includes(c)), [])
  }
  {
    const { store, db } = await inbox()
    const a = (await intake(db, "awaiting_review", new Date().toISOString()))!
    const r = await askSend(store, db, a)
    assert.deepEqual([r.status, r.body.sent?.sent, mail.sent, await stateOf(db)], [200, true, [DRAFT_TEXT], "sent"], JSON.stringify(r.body))
  }
})

test("Ask's Send card sends nothing for a website inquiry already answered by hand", async () => {
  const { store, db, write } = await inbox()
  const a = (await intake(db, "awaiting_review", new Date().toISOString()))!
  assert.equal((await write()).status, 200)
  assert.equal((await askSend(store, db, a)).status, 409)
  // And when the inquiry was closed some other way, with the draft still waiting.
  const again = await inbox()
  const b = (await intake(again.db, "awaiting_review", new Date().toISOString()))!
  await again.store.collection("submission_states").doc(`contact_forms:${FORM}`).set({ state: "dismissed" })
  const r = await askSend(again.store, again.db, b)
  assert.equal(r.status, 409)
  assert.match(r.body.error!, /already answered or closed/)
  assert.deepEqual(mail.sent, [])
})

test("Write reply sends nothing while Stop all is on or its switch cannot be read, and leaves the draft waiting", async () => {
  const { store, db, write } = await inbox()
  await intake(db, "awaiting_review", new Date().toISOString())
  const refused = async (why: string) => {
    const r = await write()
    assert.deepEqual([r.status, mail.sent, await stateOf(db)], [409, [], "awaiting_review"], why)
    assert.match(r.body.error!, /^Not sent: Stop all is on/)
  }
  await stopAll(store, true)
  await refused("Stop all on")
  await stopAll(store, "off")
  await refused("a value that is not the switch")
  await stopAll(store, false)
  const collection = store.collection.bind(store)
  store.collection = (path) => {
    if (path === "crm_meta") throw new Error("the read failed")
    return collection(path)
  }
  await refused("a failed read")
  store.collection = collection
  assert.equal((await write()).status, 200, "and it sends once Stop all is off")
})

test("Stop all pressed after the draft was set aside still stops the hand-written reply", async () => {
  const { store, db, write } = await inbox()
  await intake(db, "awaiting_review", new Date().toISOString())
  // The stop lands with the write that sets the draft aside: after the first read of the switch, before the send.
  const commit = store.commit.bind(store)
  store.commit = (writes) => {
    store.commit = commit
    commit(writes)
    commit([{ kind: "set", path: "crm_meta/agent_controls", data: { stopped: true } }])
  }
  const r = await write()
  assert.deepEqual([r.status, mail.sent, await stateOf(db)], [409, [], "rejected"])
  await stopAll(store, false)
  assert.equal((await write()).status, 200, "the inquiry can still be answered")
})

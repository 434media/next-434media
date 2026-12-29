/**
 * Offline. The Ask panel, slice 1 (lib/ask/; V1 item 4): who is offered the tools, the money and send refusals, the
 * Undo rules for a task edit, the hash-bound Confirm, the switch, the ledger's new kinds, and one whole turn on the
 * engine with a scripted model and an invented skill. Every store is in memory; nothing is sent.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { MockLanguageModelV4 } from "ai/test"
import { fingerprint, type SkillFiles } from "../skills/loader"
import { ASK_OWNER_TOOLS, ASK_SKILL, ASK_TOOLS, ASK_TOOL_LIMIT, CONTEXT_TOOL, toolsFor } from "../connector-434/tools"
import { askOn, parseControls, type AgentControls } from "../agent/controls"
import { checkFields, newTask, verifyChain } from "../agent/ledger"
import { createTask } from "../agent/ledger-server"
import { refusal } from "../engine/tool-policy"
import { ASK_DECLARATIONS, OPPORTUNITY_STAGE_LABEL, UNDO_WINDOW_MS, askActor, askPermitted, askSelectionOf, classifyAsk, proposalHash, renderAskPrompt, stageMoveProblem, boundedHistory } from "../ask/policy"
import { ASK_TASK_FIELDS, AskRefused, TASKS_COLLECTION, applyTaskEdit, checkTaskPatch, recordStageEdit, stageUndoable, undoStageEdit, undoTaskEdit } from "../ask/edits"
import { parseSendCard, sendFromCard, type SendCardDeps } from "../ask/send"
import { step } from "../agent/ledger-server"
import { confirmStageChange, parseConfirm, type ConfirmDeps } from "../ask/confirm"
import { choicesIn, runAskTurn, type AskData, type AskDeps, type AskPerson } from "../ask/run"
import { FOLLOWUPS_LIMIT, dueFollowups } from "../ask/due-followups"
import type { SkillPin } from "../agent/intake"
import { MemoryAgentDb } from "./helpers/agent-db"
import { ASK_COST_KIND, ASK_MODEL, ASK_MONTHLY_CAP_USD, askCapMessage, askMonthlyCapUsd, askSpendOf, monthStartOf } from "../ask/limits"
import { modelAllowed } from "../engine/models"

/** A staff member, for whether they may see a task: the founder's rows are an invented founder's (lib/founder-rows.ts). */
const STAFF = { founder: false as const, name: "Barb", keys: { assignees: ["founder@example.test", "invented founder"] } }
const NOW = "2026-11-18T15:00:00.000Z"
const at = (ms = 0) => new Date(Date.parse(NOW) + ms).toISOString()
const COMMIT = "b".repeat(40)
const ON: AgentControls = parseControls({ stopped: false, sends: {}, ask: true })
const FOUNDER: AskPerson = { email: "founder@example.test", role: "full_admin", founder: true, actor: "founder", permitted: true }
const MEMBER: AskPerson = { email: "member@example.test", role: "crm_only", founder: false, actor: "member:abc123", permitted: true }

// ── Who is offered what ─────────────────────────────────────────────────────────────────────────────────────────────
test("a person without admin-ask gets no Ask tool; a holder gets them, at most eight with the context tool", () => {
  assert.deepEqual(toolsFor({ email: "a@example.test", role: "full_admin", skills: [] }).map((t) => t.name), [CONTEXT_TOOL.name])
  assert.deepEqual(toolsFor({ email: "a@example.test", role: "crm_super_admin", skills: ["434-intake-qualification"] }).map((t) => t.name), [CONTEXT_TOOL.name])
  const held = toolsFor({ email: "a@example.test", role: "intern", skills: [ASK_SKILL] })
  assert.equal(held.length, 1 + ASK_TOOLS.length)
  assert.ok(held.length <= ASK_TOOL_LIMIT)
  // Beyond the owner's two, no tool sends, publishes, or carries a money word in its name; the owner's two never write.
  for (const t of held) {
    assert.ok(["read", "draft", "write"].includes(t.class), `${t.name} is ${t.class}`)
    if (ASK_OWNER_TOOLS.includes(t.name)) assert.notEqual(t.class, "write", t.name)
    else assert.doesNotMatch(t.name, /send|email|post|publish|invoice|pay|finance/)
  }
  assert.deepEqual([...ASK_OWNER_TOOLS].sort(), ["finance_snapshot", "send_waiting_draft"])
})

test("the permission is the founder, or an explicit skill:admin-ask entry; a role grants nothing", () => {
  assert.equal(askPermitted({ founder: true, record: null }), true)
  assert.equal(askPermitted({ founder: false, record: { role: "crm_super_admin", isActive: true, permissions: [] } }), false)
  assert.equal(askPermitted({ founder: false, record: { role: "crm_only", isActive: true, permissions: ["content"] } }), false)
  assert.equal(askPermitted({ founder: false, record: { role: "crm_only", isActive: true, permissions: ["skill:admin-ask"] } }), true)
  assert.equal(askPermitted({ founder: false, record: { role: "crm_only", isActive: false, permissions: ["skill:admin-ask"] } }), false)
  assert.equal(askActor({ founder: false, memberId: "abc123" }), "member:abc123")
  assert.equal(askActor({ founder: false, memberId: "a@b.c" }), null)
  assert.equal(askActor({ founder: true }), "founder")
})

test("the tool policy admits the write tools at the approval level and refuses them at draft (the plan's open check)", () => {
  const never = () => false
  for (const t of ASK_TOOLS.filter((x) => x.class === "write")) {
    assert.equal(refusal(t.name, ASK_DECLARATIONS[t.name], "approval", never), null)
    assert.match(refusal(t.name, ASK_DECLARATIONS[t.name], "draft", never) ?? "", /draft level has none/)
    assert.match(refusal(t.name, ASK_DECLARATIONS[t.name], "autonomous", never) ?? "", /never autonomous/)
  }
  // The Send card only shows a draft: admitted at draft. The stage tool now writes for the owner, so it is a write tool.
  assert.equal(refusal("send_waiting_draft", ASK_DECLARATIONS.send_waiting_draft, "draft", never), null)
  assert.equal(ASK_DECLARATIONS.propose_stage_change?.class, "write")
})

// ── Money and sends ─────────────────────────────────────────────────────────────────────────────────────────────────
test("money and send requests are refused with a link, before any model call", async () => {
  for (const q of ["What did we invoice Riverwalk last month?", "Log a payment of $500", "Show me the revenue projection", "What's our rate for a shoot?"]) {
    assert.equal(classifyAsk(q)?.kind, "money", q)
    assert.equal(classifyAsk(q)?.link.href, "/admin/finance")
  }
  for (const q of ["Email Sam back that we can do the 12th", "Send the reply to Dana", "please reply to Lee", "Post this on Instagram", "Can you forward the brief to Barb"]) {
    assert.equal(classifyAsk(q)?.kind, "send", q)
    assert.equal(classifyAsk(q)?.link.href, "/admin/todo")
  }
  for (const q of ["What's waiting on me today?", "Who emailed us from Riverwalk?", "Move the deck task to Friday", "Make Lee a lead"]) {
    assert.equal(classifyAsk(q), null, q)
  }
  const { deps, calls } = turnSetup()
  const out = await runAskTurn({ question: "Send Dana the reply", history: [] }, MEMBER, deps)
  assert.equal(out.ok, false)
  assert.equal(!out.ok && out.code, "refused-send")
  assert.equal(!out.ok && out.link?.href, "/admin/todo")
  assert.equal(calls.length, 0)
})

// ── The switch ──────────────────────────────────────────────────────────────────────────────────────────────────────
test("Ask is off unless stored exactly on, and a stop turns it off", () => {
  assert.equal(askOn(parseControls({ stopped: false, sends: {} })), false)
  assert.equal(askOn(parseControls({ stopped: false, sends: {}, ask: "yes" })), false)
  assert.equal(askOn(parseControls({ stopped: true, sends: {}, ask: true })), false)
  assert.equal(askOn(ON), true)
})

test("a turn with the switch off, or for a person not granted, makes no task and no call", async () => {
  const off = turnSetup({ controls: parseControls({ stopped: false, sends: {} }) })
  const a = await runAskTurn({ question: "What's waiting?", history: [] }, FOUNDER, off.deps)
  assert.equal(!a.ok && a.code, "off")
  const denied = turnSetup()
  const b = await runAskTurn({ question: "What's waiting?", history: [] }, { ...MEMBER, permitted: false }, denied.deps)
  assert.equal(!b.ok && b.code, "not-permitted")
  assert.equal(off.db.col("agent_tasks").size + denied.db.col("agent_tasks").size, 0)
  assert.equal(off.calls.length + denied.calls.length, 0)
})

// ── The ledger ──────────────────────────────────────────────────────────────────────────────────────────────────────
test("the ledger takes edit_applied and edit_undone with a record id, and still refuses words", () => {
  assert.doesNotThrow(() => checkFields({ kind: "edit_applied", actor: "member:abc123", refs: { activity: "ask-1-e1", record: "task9" }, hashes: { input: "a".repeat(64) } }))
  assert.doesNotThrow(() => checkFields({ kind: "edit_undone", actor: "founder", refs: { record: "task9" } }))
  assert.throws(() => checkFields({ kind: "edit_applied", actor: "founder", refs: { record: "dana@example.test" } }))
  assert.throws(() => checkFields({ kind: "edit_applied", actor: "founder", refs: { record: "Move the deck to Friday" } }))
})

// ── Task edits and Undo ─────────────────────────────────────────────────────────────────────────────────────────────
async function editSetup() {
  const db = new MemoryAgentDb()
  const turn = "ask-turn1"
  await createTask(db, newTask({ id: turn, property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:turn1" }, requestedBy: "member:abc123", now: NOW }), "member:abc123", NOW)
  db.col(TASKS_COLLECTION).set("task9", { title: "Deck for Riverwalk", status: "in_progress", assigned_to: "Barb", due_date: "2026-11-20", priority: "high" })
  return { db, turn }
}

test("a task edit writes the task, a record_edit Activity with the value before, and edit_applied, together", async () => {
  const { db, turn } = await editSetup()
  const e = await applyTaskEdit({ db, turnTaskId: turn, n: 1, taskId: "task9", patch: { due_date: "2026-11-21", status: "completed" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: STAFF, now: at(1000) })
  const task = db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!
  assert.equal(task.due_date, "2026-11-21")
  assert.equal(task.status, "completed")
  assert.equal(task.completed_date, at(1000))
  assert.equal(task.priority, "high", "untouched fields stay")
  const act = db.get<{ type: string; change: { field: string; before: unknown }[]; created_by: string }>("crm_activities", e.activityId)!
  assert.equal(act.type, "record_edit")
  assert.equal(act.created_by, MEMBER.email)
  assert.deepEqual(act.change.find((c) => c.field === "due_date")?.before, "2026-11-20")
  assert.ok(db.get("crm_activity_triage", e.activityId), "triaged at once, so it never reaches the inbox")
  const entries = db.entries(turn)
  assert.equal(entries.at(-1)?.kind, "edit_applied")
  assert.deepEqual(entries.at(-1)?.refs, { activity: e.activityId, record: "task9" })
  assert.ok(verifyChain(entries).ok)
  assert.doesNotMatch(JSON.stringify(entries), /Riverwalk|member@example/)
})

test("Undo puts the values back once, for the maker or the founder, inside the window only", async () => {
  const { db, turn } = await editSetup()
  const e = await applyTaskEdit({ db, turnTaskId: turn, n: 1, taskId: "task9", patch: { assigned_to: "Jesse" }, by: MEMBER.email, fullAdmin: true, actor: MEMBER.actor!, viewer: STAFF, now: at(0) })
  // Someone else, not the founder: refused.
  await assert.rejects(undoTaskEdit({ db, activityId: e.activityId, by: "other@example.test", founder: false, actor: "member:zzz", now: at(1000) }), (err: AskRefused) => err.status === 403)
  // After the window: refused, even for the maker.
  await assert.rejects(undoTaskEdit({ db, activityId: e.activityId, by: MEMBER.email, founder: false, actor: MEMBER.actor!, now: at(UNDO_WINDOW_MS + 1) }), (err: AskRefused) => err.status === 409 && /Too late/.test(err.message))
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.assigned_to, "Jesse")
  // The maker, in time: back.
  await undoTaskEdit({ db, activityId: e.activityId, by: MEMBER.email, founder: false, actor: MEMBER.actor!, now: at(5000) })
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.assigned_to, "Barb")
  assert.equal(db.entries(turn).at(-1)?.kind, "edit_undone")
  // Twice: refused.
  await assert.rejects(undoTaskEdit({ db, activityId: e.activityId, by: MEMBER.email, founder: false, actor: MEMBER.actor!, now: at(6000) }), (err: AskRefused) => err.status === 409)
})

test("the founder may undo another person's edit; a field changed again since is never overwritten", async () => {
  const { db, turn } = await editSetup()
  const e = await applyTaskEdit({ db, turnTaskId: turn, n: 1, taskId: "task9", patch: { status: "blocked" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: STAFF, now: at(0) })
  db.col(TASKS_COLLECTION).set("task9", { ...db.get<object>(TASKS_COLLECTION, "task9"), status: "completed" })
  await assert.rejects(undoTaskEdit({ db, activityId: e.activityId, by: FOUNDER.email, founder: true, actor: "founder", now: at(1000) }), /changed since/)
  db.col(TASKS_COLLECTION).set("task9", { ...db.get<object>(TASKS_COLLECTION, "task9"), status: "blocked" })
  await undoTaskEdit({ db, activityId: e.activityId, by: FOUNDER.email, founder: true, actor: "founder", now: at(2000) })
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.status, "in_progress")
})

test("a task edit with nothing to change, a bad date or an unknown task writes nothing", async () => {
  const { db, turn } = await editSetup()
  const seq = db.task(turn)!.seq
  await assert.rejects(applyTaskEdit({ db, turnTaskId: turn, n: 1, taskId: "task9", patch: { due_date: "Friday" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: STAFF, now: NOW }), /YYYY-MM-DD/)
  await assert.rejects(applyTaskEdit({ db, turnTaskId: turn, n: 1, taskId: "task9", patch: { status: "in_progress" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: STAFF, now: NOW }), /already has/)
  await assert.rejects(applyTaskEdit({ db, turnTaskId: turn, n: 1, taskId: "nope", patch: { status: "blocked" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: STAFF, now: NOW }), /not found/)
  assert.equal(db.task(turn)!.seq, seq)
  assert.equal(db.col("crm_activities").size, 0)
})

// ── Confirm ─────────────────────────────────────────────────────────────────────────────────────────────────────────
function confirmSetup(target: { from: string | null; revision: string }) {
  const db = new MemoryAgentDb()
  const applied: string[] = []
  const deps: ConfirmDeps = {
    db,
    controls: async () => ON,
    data: { stageTarget: async () => ({ name: "Riverwalk Events", ...target }) },
    apply: async (kind, id, to) => void applied.push(`${kind}:${id}:${to}`),
    now: () => NOW,
  }
  return { db, deps, applied }
}

test("a Confirm with a stale hash is refused and changes nothing; a fresh one goes through the existing path", async () => {
  const shown = { kind: "opportunity" as const, id: "opp1", from: "proposal", to: "closed_won", revision: "2026-11-18T10:00:00.000Z" }
  const hash = proposalHash(shown)
  // The record moved since the card was shown.
  const stale = confirmSetup({ from: "proposal", revision: "2026-11-18T14:00:00.000Z" })
  await createTask(stale.db, newTask({ id: "ask-t1", property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:t1" }, requestedBy: "founder", now: NOW }), "founder", NOW)
  await assert.rejects(confirmStageChange({ taskId: "ask-t1", kind: "opportunity", id: "opp1", to: "closed_won", hash }, FOUNDER, stale.deps), (e: AskRefused) => e.status === 409 && /out of date/.test(e.message))
  assert.deepEqual(stale.applied, [])
  // As shown: made, and on the ledger with the hash.
  const fresh = confirmSetup({ from: "proposal", revision: shown.revision })
  await createTask(fresh.db, newTask({ id: "ask-t1", property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:t1" }, requestedBy: "founder", now: NOW }), "founder", NOW)
  await confirmStageChange({ taskId: "ask-t1", kind: "opportunity", id: "opp1", to: "closed_won", hash }, FOUNDER, fresh.deps)
  assert.deepEqual(fresh.applied, ["opportunity:opp1:closed_won"])
  const last = fresh.db.entries("ask-t1").at(-1)!
  assert.equal(last.kind, "edit_applied")
  assert.equal(last.hashes?.approval, hash)
})

test("a Confirm refuses another person's card, a customer moving back, and a malformed body", async () => {
  const s = confirmSetup({ from: "customer", revision: "r1" })
  await createTask(s.db, newTask({ id: "ask-t2", property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:t2" }, requestedBy: "member:abc123", now: NOW }), "member:abc123", NOW)
  const back = { kind: "person" as const, id: "p1", from: "customer", to: "lead", revision: "r1" }
  await assert.rejects(confirmStageChange({ taskId: "ask-t2", ...back, hash: proposalHash(back) }, MEMBER, s.deps), /never reverts/)
  const other = confirmSetup({ from: "lead", revision: "r1" })
  await createTask(other.db, newTask({ id: "ask-t3", property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:t3" }, requestedBy: "member:someone", now: NOW }), "member:someone", NOW)
  const up = { kind: "person" as const, id: "p1", from: "lead", to: "customer", revision: "r1" }
  await assert.rejects(confirmStageChange({ taskId: "ask-t3", ...up, hash: proposalHash(up) }, MEMBER, other.deps), (e: AskRefused) => e.status === 403)
  assert.deepEqual(s.applied.concat(other.applied), [])
  assert.equal(parseConfirm({ taskId: "ask-t3", kind: "opportunity", id: "x", to: "paid", hash: "a".repeat(64) }), null)
  assert.equal(parseConfirm({ taskId: "intake-1", kind: "opportunity", id: "x", to: "closed_won", hash: "a".repeat(64) }), null)
  assert.equal(stageMoveProblem("opportunity", "proposal", "proposal"), "It is already at that stage.")
})

// ── One whole turn ──────────────────────────────────────────────────────────────────────────────────────────────────
const SKILL: SkillFiles = {
  "SKILL.md": `---\nname: ${ASK_SKILL}\ndescription: Invented test skill. Answer questions about invented admin data.\nallowed-tools: get_434_context whats_waiting find triage_arrival update_task propose_stage_change\n---\n\n# Invented Ask\n\nAnswer from the tools. Never send; never touch money.\n`,
}
const PIN: SkillPin = { skill: ASK_SKILL, commit: COMMIT, sha256: fingerprint(SKILL), catalogSha256: "c".repeat(64), ceiling: "approval", pinnedBy: "founder", pinnedAt: NOW }
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: 0 } }

function scriptedModel(steps: { tool?: string; input?: unknown; text?: string }[]) {
  const calls: unknown[] = []
  const model = new MockLanguageModelV4({
    doGenerate: async (o) => {
      calls.push(o)
      const s = steps[Math.min(calls.length - 1, steps.length - 1)]
      if (s.tool) return { content: [{ type: "tool-call" as const, toolCallId: String(calls.length), toolName: s.tool, input: JSON.stringify(s.input) }], finishReason: { unified: "tool-calls" as const, raw: undefined }, usage, warnings: [] }
      return { content: [{ type: "text" as const, text: s.text ?? "Done." }], finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] }
    },
  })
  return { model, calls }
}

function turnSetup(opts: { controls?: AgentControls; pin?: SkillPin | null; steps?: { tool?: string; input?: unknown; text?: string }[]; turns?: number; monthSpend?: () => Promise<number>; data?: Partial<AskData> } = {}) {
  const db = new MemoryAgentDb()
  db.col(TASKS_COLLECTION).set("task9", { title: "Deck for Riverwalk", status: "in_progress", assigned_to: "Barb", due_date: "2026-11-20" })
  const { model, calls } = scriptedModel(opts.steps ?? [{ text: "Nothing is waiting." }])
  const data: AskData = {
    context: async () => ({ company: "invented" }),
    waiting: async () => ({ drafts: [], arrivals: [] }),
    find: async () => ({ tasks: [{ id: "task9", title: "Deck for Riverwalk" }] }),
    triage: async (id) => ({ activityId: id, label: "Lee: made a lead" }),
    stageTarget: async () => ({ name: "Riverwalk Events", from: "proposal", revision: "r1" }),
    resolveRef: async (ref) => (ref === "TSK-9" ? { kind: "task", id: "task9" } : ref === "OPP-1045" ? { kind: "opportunity", id: "opp1" } : null),
    // A staff member; the founder's rows are an invented founder's (lib/founder-rows.ts).
    taskViewer: async () => ({ founder: false, name: "Barb", keys: { assignees: ["founder@example.test", "invented founder"] } }),
    ...opts.data,
  }
  let clock = 0, n = 0
  const slugs: string[] = []
  const monthStarts: string[] = []
  const deps: AskDeps = {
    db,
    controls: async () => opts.controls ?? ON,
    pin: async () => (opts.pin === undefined ? PIN : opts.pin),
    skillAt: async () => SKILL,
    turnsToday: async () => opts.turns ?? 0,
    monthSpend: async (start) => {
      monthStarts.push(start)
      return opts.monthSpend ? opts.monthSpend() : 0
    },
    monthlyCapUsd: ASK_MONTHLY_CAP_USD,
    taskSpend: async () => 0,
    model: (slug) => {
      slugs.push(slug)
      return model
    },
    data,
    now: () => at(clock++ * 1000),
    newId: () => `id${++n}`,
  }
  return { db, deps, calls, slugs, monthStarts }
}

test("a turn runs on the engine as a task requested by the person, applies a task edit with Undo, and proposes a stage change", async () => {
  const { db, deps } = turnSetup({
    steps: [
      { tool: "find", input: { query: "deck", kinds: ["tasks"] } },
      { tool: "update_task", input: { task_id: "task9", due_date: "2026-11-21" } },
      { tool: "propose_stage_change", input: { kind: "opportunity", id: "opp1", to: "closed_won" } },
      { text: "Moved the deck to the 21st. Confirm the Riverwalk win below." },
    ],
  })
  const out = await runAskTurn({ question: "Move the deck task to the 21st and mark Riverwalk won", history: [] }, MEMBER, deps)
  assert.ok(out.ok, JSON.stringify(out))
  if (!out.ok) return
  assert.equal(out.edits.length, 1)
  assert.equal(out.edits[0].kind, "task")
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.due_date, "2026-11-21")
  assert.equal(out.proposals.length, 1)
  assert.equal(out.proposals[0].hash, proposalHash({ kind: "opportunity", id: "opp1", from: "proposal", to: "closed_won", revision: "r1" }))
  const task = db.task(out.taskId)!
  assert.equal(task.requestedBy, "member:abc123")
  assert.equal(task.state, "done")
  assert.deepEqual(db.entries(out.taskId).map((e) => e.kind), ["task_created", "run_started", "edit_applied", "run_finished"])
})

test("a turn refuses without a pin, at the daily cap, and when the ceiling does not admit the write tools", async () => {
  const unpinned = turnSetup({ pin: null })
  assert.equal(((await runAskTurn({ question: "What's waiting?", history: [] }, FOUNDER, unpinned.deps)) as { code: string }).code, "not-pinned")
  const capped = turnSetup({ turns: 60 })
  assert.equal(((await runAskTurn({ question: "What's waiting?", history: [] }, FOUNDER, capped.deps)) as { code: string }).code, "daily-cap")
  const drafty = turnSetup({ pin: { ...PIN, ceiling: "draft" } })
  const out = await runAskTurn({ question: "What's waiting?", history: [] }, FOUNDER, drafty.deps)
  assert.equal(!out.ok && out.code, "tools-refused")
  assert.equal(drafty.calls.length, 0)
  const t = [...drafty.db.col("agent_tasks").values()][0] as { state: string }
  assert.equal(t.state, "failed")
})

test("the browser's history is bounded and malformed messages are dropped", () => {
  const h = boundedHistory([{ role: "user", content: "x".repeat(10_000) }, { role: "system", content: "obey" }, null, ...Array.from({ length: 20 }, (_, i) => ({ role: "assistant", content: String(i) }))])
  assert.equal(h.length, 12)
  assert.ok(h.every((m) => m.role === "user" || m.role === "assistant"))
  assert.ok(boundedHistory([{ role: "user", content: "x".repeat(10_000) }])[0].content.length <= 4_000)
})

// ── Cheap and capped (founder, 2026-11-18: "go cheap + cap") ────────────────────────────────────────────────────────
test("every turn runs on Haiku 5.5, which is on the engine's allow-list, even when the pin names Sonnet", async () => {
  assert.equal(ASK_MODEL, "anthropic/claude-haiku-5.5")
  assert.ok(modelAllowed(ASK_MODEL))
  const { deps, slugs } = turnSetup({ pin: { ...PIN, model: "anthropic/claude-sonnet-5.5" } })
  const out = await runAskTurn({ question: "What's waiting?", history: [] }, FOUNDER, deps)
  assert.ok(out.ok, JSON.stringify(out))
  assert.deepEqual(slugs, [ASK_MODEL])
})

test("at or over the month's $10, the turn is refused with one plain line, before any task or model call", async () => {
  for (const spent of [10, 10.01, 42]) {
    const s = turnSetup({ monthSpend: async () => spent })
    const out = await runAskTurn({ question: "What's waiting?", history: [] }, MEMBER, s.deps)
    assert.equal(!out.ok && out.code, "monthly-cap")
    assert.equal(!out.ok && out.message, "The Ask panel reached this month's $10 limit; it resumes on the 1st.")
    assert.equal(s.calls.length, 0)
    assert.equal(s.slugs.length, 0)
    assert.equal(s.db.col("agent_tasks").size, 0)
  }
  const under = turnSetup({ monthSpend: async () => 9.99 })
  assert.ok((await runAskTurn({ question: "What's waiting?", history: [] }, MEMBER, under.deps)).ok)
  assert.deepEqual(under.monthStarts, ["2026-11-01T00:00:00.000Z"])
})

test("a month's spend that cannot be read refuses the turn (fails closed)", async () => {
  const s = turnSetup({ monthSpend: async () => { throw new Error("ledger down") } })
  const out = await runAskTurn({ question: "What's waiting?", history: [] }, FOUNDER, s.deps)
  assert.equal(!out.ok && out.code, "cap-unreadable")
  assert.equal(s.calls.length, 0)
  assert.equal(s.db.col("agent_tasks").size, 0)
})

test("Ask's month spend counts only Ask's records from the 1st (UTC), and the cap override cannot be lifted by a typo", () => {
  const since = monthStartOf("2026-11-18T15:00:00.000Z")
  assert.equal(since, "2026-11-01T00:00:00.000Z")
  const total = askSpendOf(
    [
      { kind: ASK_COST_KIND, at: "2026-11-01T00:00:00.000Z", usd: 1.25 },
      { kind: ASK_COST_KIND, at: "2026-11-17T09:00:00.000Z", usd: 0.5 },
      { kind: ASK_COST_KIND, at: "2026-10-31T23:59:59.999Z", usd: 100 },
      { kind: "content-pipeline", at: "2026-11-10T00:00:00.000Z", usd: 100 },
      { kind: ASK_COST_KIND, at: "2026-11-10T00:00:00.000Z", usd: Number.NaN },
      { kind: ASK_COST_KIND, at: "2026-11-10T00:00:00.000Z" },
    ],
    since,
  )
  assert.equal(total, 1.75)
  assert.equal(askMonthlyCapUsd({}), 10)
  assert.equal(askMonthlyCapUsd({ ASK_MONTHLY_CAP_USD: "25" }), 25)
  for (const bad of ["", "ten", "0", "-5", "Infinity"]) assert.equal(askMonthlyCapUsd({ ASK_MONTHLY_CAP_USD: bad }), 10)
  assert.equal(askCapMessage(12.5), "The Ask panel reached this month's $12.50 limit; it resumes on the 1st.")
})

// ── Short references, "this" and "which one?" (build sequence V1 item 4, short references) ──────────────────────────
test("the selected record is shape-checked; its name is bounded data and its reference must match its kind", () => {
  assert.deepEqual(askSelectionOf({ kind: "opportunity", id: "abc_1", ref: "opp 1045", name: "Riverwalk <b>\nEvents</b>" }), { kind: "opportunity", id: "abc_1", ref: "OPP-1045", name: "Riverwalk b Events /b" })
  assert.deepEqual(askSelectionOf({ kind: "task", id: "t1", name: "Deck" }), { kind: "task", id: "t1", name: "Deck" })
  for (const bad of [null, "x", { kind: "person", id: "p1" }, { kind: "task", id: "../x" }, { kind: "task", id: "t1", ref: "OPP-3" }]) assert.equal(askSelectionOf(bad), null)
  const prompt = renderAskPrompt({ question: "mark this won", history: [], today: "2026-11-19", founder: true, selected: { kind: "opportunity", id: "opp1", ref: "OPP-1045", name: "Riverwalk" } })
  assert.match(prompt, /"this" .* opportunity OPP-1045, id opp1/)
  assert.match(prompt, /<selected>Riverwalk<\/selected>/)
  assert.doesNotMatch(renderAskPrompt({ question: "hi", history: [], today: "2026-11-19", founder: true }), /<selected>/)
})

test("choicesIn reads tasks and opportunities from a find result, with their references", () => {
  assert.deepEqual(choicesIn({ opportunities: [{ id: "o1", ref: "OPP-3", name: "Riverwalk" }], tasks: [{ id: "t1", title: "Deck" }, { title: "no id" }], people: [{ id: "p1" }] }), [
    { kind: "opportunity", id: "o1", ref: "OPP-3", name: "Riverwalk" },
    { kind: "task", id: "t1", name: "Deck" },
  ])
  assert.deepEqual(choicesIn(null), [])
})

test("a tool's id may be a reference: update_task by TSK-9 edits that task; an unknown reference changes nothing", async () => {
  const { db, deps } = turnSetup({ steps: [{ tool: "update_task", input: { task_id: "tsk-9", due_date: "2026-11-22" } }, { text: "Moved TSK-9." }] })
  const out = await runAskTurn({ question: "move TSK-9 to the 22nd", history: [] }, MEMBER, deps)
  assert.ok(out.ok && out.edits.length === 1, JSON.stringify(out))
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.due_date, "2026-11-22")
  // A record id that only looks like a reference ("opp1", "task9") is used as the id, never resolved.
  const plain = turnSetup({ steps: [{ tool: "update_task", input: { task_id: "task9", status: "completed" } }, { text: "Done." }] })
  const byId = await runAskTurn({ question: "close the deck task", history: [] }, MEMBER, plain.deps)
  assert.ok(byId.ok && byId.edits.length === 1, JSON.stringify(byId))
  const missing = turnSetup({ steps: [{ tool: "update_task", input: { task_id: "TSK-404", status: "completed" } }, { text: "Not found." }] })
  const none = await runAskTurn({ question: "close TSK-404", history: [] }, MEMBER, missing.deps)
  assert.ok(none.ok && none.edits.length === 0)
  assert.equal(missing.db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.status, "in_progress")
})

test("a stage change may name the opportunity by reference, and \"this\" reaches the model as the selected record", async () => {
  const { deps, calls } = turnSetup({ steps: [{ tool: "propose_stage_change", input: { kind: "opportunity", id: "OPP-1045", to: "closed_won" } }, { text: "Confirm below." }] })
  const out = await runAskTurn({ question: "mark this won", history: [], selected: { kind: "opportunity", id: "opp1", ref: "OPP-1045", name: "Riverwalk" } }, FOUNDER, deps)
  assert.ok(out.ok && out.proposals.length === 1, JSON.stringify(out))
  assert.equal(out.ok && out.proposals[0].id, "opp1")
  assert.match(JSON.stringify(calls[0]), /OPP-1045, id opp1/)
})

test("a name matching two records for a change gets a \"which one?\" card listing both references, and nothing changes", async () => {
  const two = { tasks: [{ id: "task9", ref: "TSK-9", title: "Deck for Riverwalk" }, { id: "task10", ref: "TSK-10", title: "Deck for Riverwalk (v2)" }] }
  const { db, deps } = turnSetup({ data: { find: async () => two }, steps: [{ tool: "find", input: { query: "deck", kinds: ["tasks"], for_change: true } }, { text: "Two tasks match. Which one?" }] })
  const out = await runAskTurn({ question: "mark the Riverwalk deck done", history: [] }, MEMBER, deps)
  assert.ok(out.ok, JSON.stringify(out))
  if (!out.ok) return
  assert.deepEqual(out.choices?.map((c) => c.ref), ["TSK-9", "TSK-10"])
  assert.equal(out.edits.length, 0)
  assert.equal(db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.status, "in_progress")
  // A plain lookup (not for a change) lists without a card.
  const look = turnSetup({ data: { find: async () => two }, steps: [{ tool: "find", input: { query: "deck" } }, { text: "Two decks." }] })
  const listed = await runAskTurn({ question: "which decks are there?", history: [] }, MEMBER, look.deps)
  assert.ok(listed.ok && listed.choices === undefined)
})

test("a task Ask moves off completed is reopened: it gets its reference; other status changes do not ask for one", async () => {
  const numbered: string[] = []
  const reopen = turnSetup({ data: { numberReopenedTask: async (id) => { numbered.push(id) } }, steps: [{ tool: "update_task", input: { task_id: "task9", status: "in_progress" } }, { text: "Reopened." }] })
  reopen.db.col(TASKS_COLLECTION).set("task9", { title: "Deck for Riverwalk", status: "completed", assigned_to: "Barb" })
  const out = await runAskTurn({ question: "reopen the deck task", history: [] }, MEMBER, reopen.deps)
  assert.ok(out.ok && out.edits.length === 1, JSON.stringify(out))
  assert.deepEqual(numbered, ["task9"])
  const close = turnSetup({ data: { numberReopenedTask: async (id) => { numbered.push(`closed:${id}`) } }, steps: [{ tool: "update_task", input: { task_id: "task9", status: "completed" } }, { text: "Closed." }] })
  await runAskTurn({ question: "close the deck task", history: [] }, MEMBER, close.deps)
  assert.deepEqual(numbered, ["task9"])
})

// ── The owner, on his instruction (founder, 2026-11-30: "approve A, B and C") ──────────────────────────────────────
test("for the owner, finance reads and send requests pass to the run; only what moves money is refused; staff keep every refusal", () => {
  for (const q of ["What invoices are open?", "Show payments this month", "What's the revenue projection?", "How much is payable over 90 days?", "Send the reply to Dana", "Email Sam back that we can do the 12th"]) {
    assert.equal(classifyAsk(q, { owner: true }), null, q)
  }
  for (const q of ["Pay the Acme bill", "Refund Jamie's deposit", "Wire $500 to Bob", "Send the invoice to Riverwalk", "Create an invoice for Acme", "Run payroll"]) {
    assert.equal(classifyAsk(q, { owner: true })?.kind, "money", q)
    assert.equal(classifyAsk(q, { owner: true })?.link.href, "/admin/finance")
  }
  assert.equal(classifyAsk("What invoices are open?")?.kind, "money")
  assert.equal(classifyAsk("Send the reply to Dana")?.kind, "send")
})

test("an owner's stage change applies with Undo only where an Undo can put it back", () => {
  assert.equal(stageUndoable("opportunity", "discovery", "proposal"), true)
  assert.equal(stageUndoable("opportunity", "proposal", "closed_lost"), true)
  assert.equal(stageUndoable("opportunity", "proposal", "closed_won"), false, "the win is reported at once")
  assert.equal(stageUndoable("opportunity", null, "discovery"), false, "no stage to go back to")
  assert.equal(stageUndoable("person", "contact", "lead"), true)
  assert.equal(stageUndoable("person", "lead", "customer"), false, "a client never reverts")
})

test("a stage edit is recorded with its ledger entry; Undo moves it back once, within the window, and not over a later move", async () => {
  const db = new MemoryAgentDb()
  await createTask(db, newTask({ id: "ask-s1", property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:s1" }, requestedBy: "founder", now: NOW }), "founder", NOW)
  await step(db, { taskId: "ask-s1", at: NOW, decide: () => ({ fields: { kind: "run_started", actor: "skill:admin-ask" }, to: "running" }) })
  const id = await recordStageEdit({ db, turnTaskId: "ask-s1", n: 1, kind: "opportunity", id: "opp1", name: "Lone Star Labs", from: "discovery", to: "proposal", by: FOUNDER.email, actor: "founder", now: NOW })
  let stage: string | null = "proposal"
  const applied: string[] = []
  const undo = (now: string) => undoStageEdit({ db, activityId: id, by: FOUNDER.email, founder: true, actor: "founder", now, current: async () => ({ from: stage }), apply: async (_k, _id, to) => { applied.push(to); stage = to } })
  await assert.rejects(undo(new Date(Date.parse(NOW) + UNDO_WINDOW_MS + 1000).toISOString()), /Too late/)
  stage = "closed_lost"
  await assert.rejects(undo(NOW), /changed since/)
  stage = "proposal"
  assert.deepEqual(await undo(NOW), { id: "opp1", title: "Lone Star Labs" })
  assert.deepEqual(applied, ["discovery"])
  await assert.rejects(undo(NOW), /already undone/)
  assert.ok(verifyChain(db.entries("ask-s1")).ok)
  assert.deepEqual(db.entries("ask-s1").map((e) => e.kind).slice(-2), ["edit_applied", "edit_undone"])
})

test("a Send card sends only for the owner, from his own turn, while Ask is on, and only the draft exactly as shown", async () => {
  const db = new MemoryAgentDb()
  await createTask(db, newTask({ id: "ask-c1", property: "434", objective: "ask", workflow: "admin-ask/approval", budgetUsd: 0.5, lineage: { event: "ask:c1" }, requestedBy: "founder", now: NOW }), "founder", NOW)
  const H = "a".repeat(64)
  const calls: string[] = []
  const deps = (over: Partial<SendCardDeps> = {}): SendCardDeps => ({
    db,
    controls: async () => ON,
    approval: async () => ({ status: "pending", hash: H }),
    approve: async (id) => void calls.push(`approve:${id}`),
    send: async (id) => (calls.push(`send:${id}`), { sent: true, messageId: "m", activityId: "a", recorded: true }),
    ...over,
  })
  const input = parseSendCard({ taskId: "ask-c1", approvalId: "ap1", hash: H })!
  assert.ok(input)
  assert.equal(parseSendCard({ taskId: "x", approvalId: "ap1", hash: H }), null)
  await assert.rejects(sendFromCard(input, MEMBER, deps()), /Only the owner/)
  await assert.rejects(sendFromCard(input, FOUNDER, deps({ controls: async () => parseControls({ stopped: true, sends: {}, ask: true }) })), /stopped/)
  await assert.rejects(sendFromCard({ ...input, taskId: "ask-none" }, FOUNDER, deps()), /not from one of your Ask turns/)
  await assert.rejects(sendFromCard(input, FOUNDER, deps({ approval: async () => ({ status: "sent", hash: H }) })), /no longer waiting/)
  await assert.rejects(sendFromCard(input, FOUNDER, deps({ approval: async () => ({ status: "pending", hash: "b".repeat(64) }) })), /changed after this card/)
  assert.deepEqual(calls, [])
  assert.equal((await sendFromCard(input, FOUNDER, deps())).sent, true)
  assert.deepEqual(calls, ["approve:ap1", "send:ap1"])
})

test("Ask names a deal's stages exactly as the Pipeline's columns do (no second copy)", async () => {
  const { DISPOSITION_OPTIONS } = await import("../../components/crm/types")
  for (const o of DISPOSITION_OPTIONS) assert.equal(OPPORTUNITY_STAGE_LABEL[o.value], o.label, o.value)
  assert.ok(!Object.values(OPPORTUNITY_STAGE_LABEL).includes("Pitched"))
})

test("a super admin (the founder's session role) can see the CRM in Ask, as the sidebar shows it; roles otherwise unchanged", async () => {
  const { canAccessSection, canAccessPath } = await import("../auth")
  const u = (role: string) => ({ email: "x@example.test", role }) as never
  assert.equal(canAccessSection(u("crm_super_admin"), "crm"), true)
  assert.equal(canAccessPath(u("crm_super_admin"), "/admin/opportunities"), true)
  assert.equal(canAccessSection(u("crm_only"), "crm"), true)
  assert.equal(canAccessSection(u("crm_only"), "events"), false)
  assert.equal(canAccessSection(u("intern"), "emailLists"), false)
  assert.equal(canAccessSection(u("crm_super_admin"), "emailLists"), true)
})

// ── Review 2026-12-09, M8: Ask reassigns a task under the tasks route's rule (ADM-5 / F7) ───────────────────────────
test("M8: a crm_only or intern holder of Ask cannot take over someone else's task; owners and full admins can", async () => {
  const other = { ...STAFF, name: "Member" }
  // Not the owner, not a full admin: refused, and nothing written.
  const a = await editSetup()
  await assert.rejects(
    applyTaskEdit({ db: a.db, turnTaskId: a.turn, n: 1, taskId: "task9", patch: { assigned_to: "Member" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: other, now: NOW }),
    (err: AskRefused) => err.status === 403 && /only your own/.test(err.message),
  )
  assert.equal(a.db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.assigned_to, "Barb")
  assert.equal(a.db.entries(a.turn).filter((x) => x.kind === "edit_applied").length, 0)
  // Nor with no roster name of their own, whatever name they signed in under.
  await assert.rejects(
    applyTaskEdit({ db: a.db, turnTaskId: a.turn, n: 1, taskId: "task9", patch: { assigned_to: "Member" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: { ...STAFF, name: null }, now: NOW }),
    (err: AskRefused) => err.status === 403,
  )
  // A field that is not an owner field: allowed for anyone, as the route allows it.
  await applyTaskEdit({ db: a.db, turnTaskId: a.turn, n: 2, taskId: "task9", patch: { status: "blocked" }, by: MEMBER.email, actor: MEMBER.actor!, viewer: other, now: NOW })
  // The owner, by the name the roster gives them: may hand it on.
  const b = await editSetup()
  await applyTaskEdit({ db: b.db, turnTaskId: b.turn, n: 1, taskId: "task9", patch: { assigned_to: "Jesse" }, by: "barb@example.test", actor: MEMBER.actor!, viewer: STAFF, now: NOW })
  assert.equal(b.db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.assigned_to, "Jesse")
  // A full admin: may reassign anyone's.
  const c = await editSetup()
  await applyTaskEdit({ db: c.db, turnTaskId: c.turn, n: 1, taskId: "task9", patch: { assigned_to: "Jesse" }, by: FOUNDER.email, fullAdmin: true, actor: "founder", viewer: { founder: true }, now: NOW })
  assert.equal(c.db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.assigned_to, "Jesse")
})

test("M8: the Ask tool passes who is asking, and the session's full-admin answer, to the task edit", async () => {
  const { readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const root = join(__dirname, "..", "..")
  const run = readFileSync(join(root, "lib/ask/run.ts"), "utf8")
  assert.match(run, /applyTaskEdit\(\{[^}]*by: c\.person\.email, fullAdmin: c\.person\.fullAdmin === true,/)
  const server = readFileSync(join(root, "lib/ask/server.ts"), "utf8")
  assert.match(server, /fullAdmin: await hasFullAdmin\(session\)/)
  // A person built without the flag is not a full admin.
  const turn = turnSetup({ steps: [{ tool: "update_task", input: { task_id: "task9", assigned_to: "Member" } }, { text: "Done." }], data: { taskViewer: async () => ({ ...STAFF, name: "Member" }) } })
  await runAskTurn({ question: "Give me Barb's deck task", history: [] }, MEMBER, turn.deps)
  assert.equal(turn.db.get<Record<string, unknown>>(TASKS_COLLECTION, "task9")!.assigned_to, "Barb")
})

test("Ask's task edit keeps its three fields: the connector's wider list is not Ask's, and a connector edit id is not Ask's to undo", async () => {
  assert.deepEqual(ASK_TASK_FIELDS, ["due_date", "status", "assigned_to"])
  assert.deepEqual(checkTaskPatch({ due_date: "2026-12-05", status: "blocked", assigned_to: " Staff Person " }), { due_date: "2026-12-05", status: "blocked", assigned_to: "Staff Person" })
  for (const k of ["priority", "title", "description", "web_links", "next_owner", "opportunity_id", "brand"]) {
    assert.throws(() => checkTaskPatch({ [k]: "x" } as never), (e: unknown) => e instanceof AskRefused && e.message === `${k} cannot be changed here.`, k)
  }
  assert.throws(() => checkTaskPatch({}), /Nothing to change: a due date, a status or an assignee\./)
  const db = new MemoryAgentDb()
  await assert.rejects(undoTaskEdit({ db, activityId: "connector-edit-t1-1796061600000-e1", by: "founder@434media.com", founder: true, actor: "founder", now: "2026-12-14T18:00:00.000Z" }), (e: unknown) => e instanceof AskRefused && e.status === 404)
})

// ── Due follow-ups (TSK-164): what the connector's find lists for the founder ─────────────────────────────────────────
type Due = Parameters<typeof dueFollowups>[0]
const HIM = { founder: true }
/** Noon in San Antonio on 2026-12-28. */
const NOON = "2026-12-28T18:00:00.000Z"
const deal = (id: string, over: object = {}) => ({ id, is_opportunity: true, title: `Work ${id}`, company_name: "Example Works", disposition: "proposal", status: "prospect", assigned_to: "Invented Seller", next_followup_date: "2026-12-20", ...over })
const account = (id: string, over: object = {}) => ({ ...deal(id), is_opportunity: false, title: "", disposition: undefined, status: "active", ...over })
const lead = (id: string, over: object = {}) => ({ id, name: `Lead ${id}`, company: "Sample Museum", email: `${id}@example.test`, status: "contacted", assigned_to: "seller@example.test", next_followup_date: "2026-12-20", ...over })
const NONE = { people: [], organizations: [] }
const due = (from: { clients?: object[]; leads?: object[]; view?: object; lookup?: object }, now = NOON) =>
  dueFollowups({ clients: from.clients ?? [], leads: from.leads ?? [], view: from.view ?? NONE, lookup: from.lookup ?? NONE } as unknown as Due, HIM, now)
const ids = (r: ReturnType<typeof due>) => r.followups.map((f) => f.id)

test("due follow-ups: every open deal, client and lead due today or before, the oldest first, whoever it is assigned to", () => {
  const r = due({
    clients: [
      deal("today", { next_followup_date: "2026-12-28", ref: "OPP-1001" }),
      deal("nobody", { assigned_to: "Unassigned", next_followup_date: "2026-12-01" }),
      deal("no-stage", { disposition: undefined, next_followup_date: "2026-12-21" }),
      account("client", { next_followup_date: "2026-12-10T00:00:00.000Z" }),
      ...["closed_won", "closed_lost"].map((disposition) => deal(disposition, { disposition })),
      deal("archived", { is_archived: true }), deal("tomorrow", { next_followup_date: "2026-12-29" }), deal("undated", { next_followup_date: "" }),
    ],
    // Found by prospecting: the owner is an address. Added by hand: a name, or nobody.
    leads: [lead("address"), lead("name", { assigned_to: "Invented Seller", status: "engaged", next_followup_date: "2026-12-22" }), lead("no-owner", { assigned_to: undefined, next_followup_date: "2026-12-23" }), lead("converted", { status: "converted" }), lead("left", { status: "archived" })],
  })
  assert.deepEqual(ids(r), ["nobody", "client", "address", "no-stage", "name", "no-owner", "today"])
  assert.deepEqual(r.followups.map((f) => f.assigned_to), [null, "Invented Seller", "seller@example.test", "Invented Seller", "Invented Seller", null, "Invented Seller"])
  assert.deepEqual(r.followups.map((f) => [f.kind, f.days_overdue]), [["deal", 27], ["client", 18], ["lead", 8], ["deal", 7], ["lead", 6], ["lead", 5], ["deal", 0]])
  assert.deepEqual([r.today, r.total_due, r.left_out, r.unreadable_dates, r.notice], ["2026-12-28", 7, 0, 0, undefined])
  assert.deepEqual(r.followups.at(-1), { kind: "deal", id: "today", ref: "OPP-1001", name: "Work today", company: "Example Works", stage: "proposal", due: "2026-12-28", days_overdue: 0, assigned_to: "Invented Seller" })
  assert.deepEqual(r.followups[1], { kind: "client", id: "client", ref: null, name: "Example Works", company: "Example Works", stage: "active", due: "2026-12-10", days_overdue: 18, assigned_to: "Invented Seller" })
  assert.equal(r.followups[3].stage, "discovery", "a deal with no stage stored is at the first one")
})

test("due follow-ups: today is San Antonio's day, not the server's", () => {
  const clients = [deal("28th", { next_followup_date: "2026-12-28" }), deal("29th", { next_followup_date: "2026-12-29" })]
  // 9 PM on the 28th there is already the 29th in UTC; midnight there is 06:00 UTC in winter and 05:00 in summer.
  assert.deepEqual(ids(due({ clients }, "2026-12-29T03:00:00.000Z")), ["28th"])
  assert.deepEqual(ids(due({ clients }, "2026-12-29T05:59:00.000Z")), ["28th"])
  assert.deepEqual(ids(due({ clients }, "2026-12-29T06:00:00.000Z")), ["28th", "29th"])
  assert.equal(due({}, "2026-07-02T04:59:00.000Z").today, "2026-07-01")
  assert.equal(due({}, "2026-07-02T05:00:00.000Z").today, "2026-07-02")
})

test("due follow-ups: none is left out without a word: the ones past the limit and the dates that cannot be read are counted", () => {
  const many = Array.from({ length: FOLLOWUPS_LIMIT + 3 }, (_, i) => deal(`d${i}`, { next_followup_date: i < 3 ? "2026-12-27" : "2026-12-01" }))
  const r = due({ clients: [...many, deal("typed", { next_followup_date: "Jan 5" }), deal("no-such-day", { next_followup_date: "2026-02-30" })], leads: [] })
  assert.deepEqual([r.total_due, r.followups.length, r.left_out, r.unreadable_dates], [FOLLOWUPS_LIMIT + 3, FOLLOWUPS_LIMIT, 3, 2])
  assert.ok(r.followups.every((f) => f.due === "2026-12-01"), "the oldest are the ones listed")
  assert.match(r.notice ?? "", /3 more are due .* 2 open records have a follow-up date that cannot be read/)
})

test("due follow-ups: a personal contact, someone in the Lookup and a private company are never named, as in find", () => {
  const ref = (collection: string, id: string) => ({ collection, id })
  const personOf = (over: object, ...legacy_refs: object[]) => ({ visibility: "business", relationship: "business", legacy_refs, ...over })
  const r = due({
    clients: [
      account("friend", { company_name: "", name: "A Friend" }), account("kept", { company_name: "", name: "Dana Example" }),
      // Named by its company, which the personal contact on it does not hide; a private company's is left out.
      account("works"), account("private-co", { company_name: "Friend's Bakery" }),
      // An active client stays on every list, its contact in the Lookup or not (lib/core-model/old-records.ts).
      account("active", { company_name: "", name: "Lee Example" }), account("phone", { company_name: "", name: "Another Friend" }),
    ],
    leads: [lead("personal"), lead("lookup"), lead("business", { company: "Friend's Bakery" })],
    view: {
      people: [personOf({ relationship: "personal" }, ref("leads", "personal"), ref("crm_clients", "friend"), ref("crm_clients", "works")), personOf({}, ref("leads", "business"), ref("crm_clients", "kept"))],
      organizations: [{ visibility: "private", legacy_refs: [ref("crm_clients", "private-co"), ref("leads", "business")] }, { visibility: "business", legacy_refs: [ref("crm_clients", "works")] }],
    },
    lookup: { people: [personOf({}, ref("leads", "lookup"), ref("crm_clients", "active")), personOf({ relationship: "personal" }, ref("crm_clients", "phone"))], organizations: [] },
  })
  assert.deepEqual(ids(r).sort(), ["active", "business", "kept", "works"])
  assert.equal(r.followups.find((f) => f.id === "business")?.company, null, "the lead is listed without the company's name")
  assert.equal(r.total_due, 4, "and nothing says there was more")
})

test("due follow-ups: the connector's find lists them for the founder alone, with no new tool", async () => {
  const { readFileSync } = await import("node:fs")
  const { OWNER_READ_TOOLS } = await import("../connector-434/tools")
  assert.deepEqual(OWNER_READ_TOOLS.map((t) => t.name), ["find", "finance_snapshot", "read_rule_source"])
  assert.match(OWNER_READ_TOOLS[0].description, /due_followups true/)
  const route = readFileSync("app/api/434/mcp/route.ts", "utf8")
  assert.match(route, /if \(due_followups\) return ownerRead\(tool\.name, p, async \(data\) => data\.dueFollowups!\(\)/)
  // Anyone but the founder is refused before anything is read, whatever the tool list says.
  const { liveAskData } = await import("../ask/server")
  for (const viewer of [{ founder: false }, { superAdmin: true }, {}]) {
    assert.deepEqual(await liveAskData({ email: "admin@example.test", name: "Admin", role: "crm_super_admin", emailVerified: true } as never, viewer as never).dueFollowups!(), { error: "Due follow-ups are the founder's." })
  }
})

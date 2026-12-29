/**
 * The skill scout (lib/agent/scout.ts, lib/agent/scout-server.ts; 434 build sequence V1 item 5). Slice 1: each
 * threshold on invented fixtures, the evidence the canon asks every recommendation to cite, the five-proposal cap, the
 * hold on Chief of Staff, the founder's six initial priorities as cases, the switch, the daily cron the watchdog reads,
 * and that it calls no model. Slice 2: the proposal ids and holds, the founder's row, the one-transaction writer, his
 * decision in the Scout drawer, the Today line, Polí's skip, that a Scout row is his alone, and that it writes only a
 * proposal and a decision. Approve stamps the build coordinator as next owner; no staff member sees a Scout row, and none
 * is handed on. Every name, task and word here is invented.
 * Run: tsx --test lib/__tests__/skill-scout.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { newTask, type AgentTask, type LedgerEntry, type TaskState } from "../agent/ledger"
import type { StoredApproval } from "../agent/review"
import type { StoredExamReport } from "../agent/exam-reports"
import { parseControls, skillMode } from "../agent/controls"
import { jobOf, parseCron } from "../cron-watchdog"
import { STAGING_PROJECT_ID } from "../preview-auth"
import { FAILURE_REPEATS, LOG_WINDOW_DAYS, MAX_OPEN_PROPOSALS, SCOUT_SKILL, ScoutRefused, checkScoutDecision, planScout, proposalId, scoutDrawerView, scoutLine, scoutRowView, scoutTaskRecord, scoutTodayLine, skillOf, type ScoutInput, type ScoutRowView } from "../agent/scout"
import { decideProposal, readScoutMode, readScoutToday, runScoutPass } from "../agent/scout-server"
import { controlsChangeLoosens } from "../founder-step-up"
import { SCOUT_SOURCE, planPass, routeTask, type PoliTaskView } from "../agent/poli"
import { taskView } from "../agent/poli-server"
import { todayBrief, type TodayLine } from "../agent/today"
import { FOUNDER_TODO_SOURCES, handRefusal, openTaskRows } from "../connector-434/work"
import { founderRowKeys, maySeeTask, visibleTasks, type TaskViewer } from "../founder-rows"
import { nextOwnerLabel, normalizeNextOwner } from "../next-owner"
import { hasOwner, newTaskProblem } from "../task-rule"
import { MemoryAgentDb } from "./helpers/agent-db"

const NOW = "2026-12-14T11:00:00.000Z"
const DAY = 24 * 3_600_000
const ago = (d: number) => new Date(Date.parse(NOW) - d * DAY).toISOString()
const OWNER = "Owner One"
const INTAKE = "434-intake-qualification"
const BCP = "brand-content-production"
const COS = "chief-of-staff"

/** A task of a skill, created `days` ago, in `state`. */
function task(id: string, skill: string, days = 2, state: TaskState = "done"): AgentTask {
  const at = ago(days)
  return { ...newTask({ id, property: "434", objective: "fixture", workflow: `${skill}/draft`, budgetUsd: 0, lineage: { event: `fixture:${id}` }, now: at }), state, updatedAt: at }
}
/** A task that failed `days` ago, and its last ledger entry, carrying the failure code. */
function failed(id: string, skill: string, code: string, days = 2): { t: AgentTask; e: LedgerEntry } {
  const t = task(id, skill, days, "failed")
  const e = { id: `${id}_3`, taskId: id, seq: 3, at: t.updatedAt, kind: "run_finished", actor: "system", reasonCode: code, prev: "p", hash: "h" } as LedgerEntry
  return { t, e }
}
/** A draft the founder decided `days` ago, on a task, with a reason code and his words. */
function decided(id: string, taskId: string, decision: "approved" | "rejected", code: string, days = 1, words = `invented words ${id}`): StoredApproval {
  const d = { by: "founder", at: ago(days), shownHash: "h", reasonCode: code, reason: words }
  return { id, path: "intake_reply", taskId, payload: { to: ["a@example.test"] }, sendAt: null, expiresAt: NOW, hash: "h", reviewReason: "fixture", createdAt: ago(days + 0.1), ...(decision === "approved" ? { approval: d } : { rejection: d }) } as unknown as StoredApproval
}
/** An exam report: `pass` of `cases` at a commit, finished `days` ago. */
function exam(id: string, skill: string, commit: string, pass: number, cases: number, days = 1): StoredExamReport {
  return { id, suite: skill, skill, model: "fixture", commit, planned: cases, status: "done", startedAt: ago(days), updatedAt: ago(days), finishedAt: ago(days), totals: { cases, pass }, cases: [], markdown: "", by: "founder" } as unknown as StoredExamReport
}
const skill = (name: string, owner: string | null = OWNER, examSuites = 1) => ({ name, owner, examSuites })
const input = (over: Partial<ScoutInput> = {}): ScoutInput => ({
  now: NOW,
  skills: [skill(INTAKE), skill(BCP), skill(COS)],
  tasks: [],
  entries: [],
  approvals: [],
  exams: [],
  pins: {},
  ...over,
})
/** Three tasks of a skill, each with a decision under one reason code. */
function threeDecisions(skillName: string, decision: "approved" | "rejected", code: string, days = [1, 2, 3]) {
  const tasks = days.map((d, i) => task(`${skillName}-${code}-${i}`, skillName, d + 0.5))
  const approvals = tasks.map((t, i) => decided(`appr-${skillName}-${code}-${i}`, t.id, decision, code, days[i]))
  return { tasks, approvals }
}

// Slice 2's fixtures: the founder, the Scout rows a fake store holds, and a read of one proposable skill.
const FOUNDER = "Founder One"
const ME = { name: FOUNDER, email: "founder@example.test" }
const TASKS = "crm_tasks"
/** The Scout rows the fake store holds, as the pass reads them. */
const rowsOf = (db: MemoryAgentDb) => [...db.col(TASKS)].map(([id, d]) => scoutRowView(id, d as Record<string, unknown>)).filter((r): r is ScoutRowView => r !== null)
/** A read with one proposable skill (three tone rejections on intake) and the rows the store holds now. */
const readOf = (db: MemoryAgentDb, over: Partial<ScoutInput> = {}) => async () => {
  const all = input({ ...threeDecisions(INTAKE, "rejected", "tone"), ...over })
  return { skills: all.skills, tasks: all.tasks, entries: all.entries, approvals: all.approvals, exams: all.exams, pins: all.pins, rows: rowsOf(db) }
}
/** A Scout row as the pass reads it. */
const row = (over: Partial<ScoutRowView> = {}): ScoutRowView => ({ id: "scout-x", skill: INTAKE, codes: ["reason:rejected:tone"], status: "not_started", raisedAt: ago(2), closedAt: null, ...over })
/** A draft pass over one proposable skill: the store and the id it raised. */
async function raised() {
  const db = new MemoryAgentDb()
  const r = await runScoutPass({ mode: async () => "draft", read: readOf(db), now: () => NOW, db, founder: async () => FOUNDER })
  assert.equal(r.proposed.length, 1)
  return { db, id: r.proposed[0] }
}
const refused = (status: number) => (e: unknown) => e instanceof ScoutRefused && e.status === status

test("a quiet log proposes nothing", () => {
  const plan = planScout(input({ tasks: [task("t1", INTAKE)] }))
  assert.deepEqual([plan.propose.length, plan.waiting.length, plan.gathering.length, plan.held.length], [0, 0, 0, 0])
  assert.match(scoutLine(plan), /would propose 0/)
})

test("threshold: one rejection reason three times in seven days proposes a rule for that skill, quoting his words", () => {
  const { tasks, approvals } = threeDecisions(INTAKE, "rejected", "tone")
  const plan = planScout(input({ tasks, approvals }))
  assert.equal(plan.propose.length, 1)
  const c = plan.propose[0]
  assert.equal(c.skill, INTAKE)
  assert.equal(c.recommendation, "improve")
  assert.deepEqual(c.triggers.map((t) => [t.kind, t.code, t.count]), [["reason", "rejected:tone", 3]])
  assert.equal(c.triggers[0].examples?.length, 3)
  assert.ok(c.triggers[0].examples?.every((w) => w.startsWith("invented words")))
})

test("threshold: two in the week are not enough, and a third outside the week does not count", () => {
  const { tasks, approvals } = threeDecisions(INTAKE, "rejected", "facts", [1, 3, 8])
  const plan = planScout(input({ tasks, approvals }))
  assert.equal(plan.propose.length + plan.gathering.length, 0)
})

test("threshold: 'Edited, then approved' three times proposes; 'Right as drafted' does not", () => {
  const edited = threeDecisions(INTAKE, "approved", "edited")
  assert.equal(planScout(input(edited)).propose[0]?.triggers[0].code, "approved:edited")
  const fine = threeDecisions(INTAKE, "approved", "as-drafted")
  assert.equal(planScout(input(fine)).propose.length, 0)
})

test("threshold: his own calls are not a skill's fault: not-now, handle-myself, solicitation and other never propose", () => {
  for (const code of ["not-now", "handle-myself", "solicitation", "other"]) {
    const plan = planScout(input(threeDecisions(INTAKE, "rejected", code)))
    assert.equal(plan.propose.length + plan.gathering.length, 0, code)
  }
})

test("threshold: reasons count per skill; three across two skills do not add up", () => {
  const a = threeDecisions(INTAKE, "rejected", "routing", [1, 2])
  const b = threeDecisions(BCP, "rejected", "routing", [3])
  const plan = planScout(input({ tasks: [...a.tasks, ...b.tasks], approvals: [...a.approvals, ...b.approvals] }))
  assert.equal(plan.propose.length + plan.gathering.length, 0)
})

test(`threshold: one failure code ${FAILURE_REPEATS} times in ${LOG_WINDOW_DAYS} days proposes; older failures and mixed codes do not`, () => {
  const three = [failed("f1", INTAKE, "stale-run", 2), failed("f2", INTAKE, "stale-run", 10), failed("f3", INTAKE, "stale-run", 27)]
  const plan = planScout(input({ tasks: three.map((x) => x.t), entries: three.map((x) => x.e) }))
  assert.deepEqual(plan.propose.map((c) => [c.skill, c.triggers[0].kind, c.triggers[0].code, c.triggers[0].count]), [[INTAKE, "failure", "stale-run", 3]])

  const old = [failed("g1", INTAKE, "stale-run", 2), failed("g2", INTAKE, "stale-run", 10), failed("g3", INTAKE, "stale-run", 29)]
  assert.equal(planScout(input({ tasks: old.map((x) => x.t), entries: old.map((x) => x.e) })).propose.length, 0)

  const mixed = [failed("h1", INTAKE, "stale-run"), failed("h2", INTAKE, "engine-failed"), failed("h3", INTAKE, "engine-wait-cap")]
  assert.equal(planScout(input({ tasks: mixed.map((x) => x.t), entries: mixed.map((x) => x.e) })).propose.length, 0)
})

test("threshold: a failed exam on the pinned version proposes; another commit, or a later pass, does not", () => {
  const tasks = [task("run1", INTAKE)]
  const failing = planScout(input({ tasks, pins: { [INTAKE]: "abc1234" }, exams: [exam("x1", INTAKE, "abc1234", 8, 10)] }))
  assert.deepEqual(failing.propose.map((c) => [c.skill, c.triggers[0].kind, c.triggers[0].code, c.triggers[0].count]), [[INTAKE, "exam", "exam-failed", 2]])

  const otherCommit = planScout(input({ tasks, pins: { [INTAKE]: "abc1234" }, exams: [exam("x2", INTAKE, "def5678", 3, 10)] }))
  assert.equal(otherCommit.propose.length, 0)

  const fixedSince = planScout(input({ tasks, pins: { [INTAKE]: "abc1234" }, exams: [exam("x3", INTAKE, "abc1234", 6, 10, 5), exam("x4", INTAKE, "abc1234", 10, 10, 1)] }))
  assert.equal(fixedSince.propose.length, 0)

  const unpinned = planScout(input({ tasks, exams: [exam("x5", INTAKE, "abc1234", 2, 10)] }))
  assert.equal(unpinned.propose.length, 0)
})

test("evidence: each proposal cites runs (date and task id), failures, tests and evals, the missing safeguard and the owner", () => {
  const { tasks, approvals } = threeDecisions(INTAKE, "rejected", "tone")
  const c = planScout(input({ tasks, approvals, pins: { [INTAKE]: "abc1234" }, exams: [exam("x1", INTAKE, "abc1234", 10, 10)] })).propose[0]
  assert.equal(c.evidence.runs, 3)
  assert.deepEqual(c.evidence.executions[0], { at: tasks[0].createdAt, task: tasks[0].id })
  assert.equal(c.evidence.failures, 3)
  assert.deepEqual(c.evidence.tests, { suites: 1, latest: { pass: 10, cases: 10, commit: "abc1234" } })
  assert.deepEqual(c.evidence.safeguards, ["rule:rejected:tone"])
  assert.equal(c.evidence.owner, OWNER)
  assert.deepEqual(c.missing, [])
})

test("evidence: missing runs, an owner or any test keeps it gathering evidence, and says which", () => {
  // A failing exam on the pin, but no run in the window.
  const noRuns = planScout(input({ pins: { [INTAKE]: "abc1234" }, exams: [exam("x1", INTAKE, "abc1234", 4, 10)] }))
  assert.deepEqual(noRuns.gathering.map((c) => [c.skill, c.recommendation, c.missing]), [[INTAKE, "keep-gathering", ["executions"]]])
  // No owner in the skill index.
  const noOwner = planScout(input({ skills: [skill(INTAKE, null)], ...threeDecisions(INTAKE, "rejected", "tone") }))
  assert.deepEqual(noOwner.gathering[0]?.missing, ["owner"])
  // No exam suite and no exam report.
  const noTests = planScout(input({ skills: [skill(BCP, OWNER, 0)], ...threeDecisions(BCP, "approved", "edited") }))
  assert.deepEqual(noTests.gathering[0]?.missing, ["tests"])
  assert.equal(noTests.propose.length, 0)
})

test("one recommendation per skill: several triggers on one skill are one proposal", () => {
  const r = threeDecisions(INTAKE, "rejected", "tone")
  const f = [failed("f1", INTAKE, "stale-run"), failed("f2", INTAKE, "stale-run"), failed("f3", INTAKE, "stale-run")]
  const plan = planScout(input({ tasks: [...r.tasks, ...f.map((x) => x.t)], approvals: r.approvals, entries: f.map((x) => x.e) }))
  assert.equal(plan.propose.length, 1)
  assert.deepEqual(plan.propose[0].triggers.map((t) => t.kind).sort(), ["failure", "reason"])
})

test(`cap: ${MAX_OPEN_PROPOSALS} open proposals at most; the rest wait, counted`, () => {
  const names = ["s-one", "s-two", "s-three", "s-four", "s-five", "s-six", "s-seven"]
  const all = names.map((n) => threeDecisions(n, "rejected", "facts"))
  const base = input({ skills: names.map((n) => skill(n)), tasks: all.flatMap((x) => x.tasks), approvals: all.flatMap((x) => x.approvals) })
  const plan = planScout(base)
  assert.equal(plan.propose.length, MAX_OPEN_PROPOSALS)
  assert.equal(plan.waiting.length, names.length - MAX_OPEN_PROPOSALS)
  const crowded = planScout({ ...base, openProposals: 4 })
  assert.deepEqual([crowded.propose.length, crowded.waiting.length], [1, 6])
  assert.match(scoutLine(plan), /would propose 5, 2 waiting/)
})

test("priority 6, Chief of Staff: no longer held since Polí's cut-over (2026-12-24); proposed on its evidence like any skill", () => {
  const f = [failed("c1", COS, "stale-run"), failed("c2", COS, "stale-run"), failed("c3", COS, "stale-run")]
  const plan = planScout(input({ tasks: f.map((x) => x.t), entries: f.map((x) => x.e) }))
  assert.deepEqual(plan.propose.map((c) => [c.skill, c.recommendation]), [[COS, "improve"]])
  assert.equal(plan.held.length, 0)
})

test("priority 5, MCU lessons into brand-content-production: three edits in a week propose improving the existing skill", () => {
  const plan = planScout(input(threeDecisions(BCP, "approved", "edited")))
  assert.deepEqual(plan.propose.map((c) => [c.skill, c.recommendation]), [[BCP, "improve"]])
})

test("priorities 1 to 4 (Storage Maintenance, Invoicing, Website Release Verification, Motion Studies) live on Drive: the one log alone never proposes them", () => {
  // Nothing in the log: no recommendation at all; their evidence reaches the scout with the Drive bridge (slice 3).
  const quiet = planScout(input())
  assert.equal([...quiet.propose, ...quiet.waiting, ...quiet.gathering, ...quiet.held].length, 0)
  // A supervised pilot with failing runs but no entry in the skill index: keep gathering evidence, no owner, no tests.
  const pilot = [failed("p1", "storage-maintenance", "stale-run"), failed("p2", "storage-maintenance", "stale-run"), failed("p3", "storage-maintenance", "stale-run")]
  const plan = planScout(input({ tasks: pilot.map((x) => x.t), entries: pilot.map((x) => x.e) }))
  assert.deepEqual(plan.gathering.map((c) => [c.skill, c.missing]), [["storage-maintenance", ["tests", "owner"]]])
  assert.equal(plan.propose.length, 0)
})

test("skillOf reads the skill from the task's workflow", () => {
  assert.equal(skillOf(`${INTAKE}/draft`), INTAKE)
  assert.equal(skillOf("admin-ask/approval"), "admin-ask")
  assert.equal(skillOf("no-slash"), "no-slash")
})

test("the switch: off unless set; Stop all turns the scout off; production reads it; only a staging preview may run", async () => {
  assert.equal(SCOUT_SKILL, "skill-scout")
  assert.equal(skillMode(parseControls({ stopped: false, skills: {} }), SCOUT_SKILL), "off")
  assert.equal(skillMode(parseControls({ stopped: false, skills: { [SCOUT_SKILL]: "proof" } }), SCOUT_SKILL), "proof")
  assert.equal(skillMode(parseControls({ stopped: true, skills: { [SCOUT_SKILL]: "proof" } }), SCOUT_SKILL), "off")
  const proof = async () => ({ stopped: false, skills: { [SCOUT_SKILL]: "proof" } })
  assert.equal(await readScoutMode({ VERCEL_ENV: "production" }, proof), "proof")
  assert.equal(await readScoutMode({ VERCEL_ENV: "production" }, async () => ({ stopped: true, skills: { [SCOUT_SKILL]: "proof" } })), "off")
  assert.equal(await readScoutMode({ VERCEL_ENV: "production" }, async () => undefined), "off")
  const staging = {
    VERCEL_ENV: "preview",
    GCP_PROJECT_NUMBER: "1",
    GCP_WORKLOAD_IDENTITY_POOL_ID: "p",
    GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "v",
    GCP_SERVICE_ACCOUNT_EMAIL: `staging-app@${STAGING_PROJECT_ID}.iam.gserviceaccount.com`,
    FIREBASE_PROJECT_ID: STAGING_PROJECT_ID,
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: STAGING_PROJECT_ID,
  }
  assert.equal(await readScoutMode(staging, proof), "proof")
  assert.equal(await readScoutMode({ ...staging, FIREBASE_PROJECT_ID: "prod-project" }, proof), "off")
  assert.equal(await readScoutMode({ VERCEL_ENV: "development" }, proof), "off")
})

test("the pass: off reads nothing; proof plans and writes nothing", async () => {
  let reads = 0
  const db = new MemoryAgentDb()
  const read = async () => {
    reads++
    return readOf(db)()
  }
  const off = await runScoutPass({ mode: async () => "off", read, now: () => NOW, db, founder: async () => FOUNDER })
  assert.deepEqual([off.mode, off.note, reads, db.commits], ["off", "off", 0, 0])
  const proof = await runScoutPass({ mode: async () => "proof", read, now: () => NOW, db, founder: async () => FOUNDER })
  assert.deepEqual([proof.mode, proof.note, proof.plan?.propose.length, proof.proposed, reads, db.commits], ["proof", "proof", 1, [], 1, 0])
})

test("guardrail: the scout calls no model and sends nothing; it writes only a proposal and a decision, through the ledger's transaction", () => {
  const root = join(__dirname, "..", "..")
  const src = (f: string) => readFileSync(join(__dirname, "..", "agent", f), "utf8")
  for (const f of ["scout.ts", "scout-server.ts"]) {
    for (const banned of ["ai-gateway", "from \"ai\"", "generateText", "send-email", "sendApprovedEmail", "resend", "googleapis", "runTransaction"]) {
      assert.ok(!src(f).toLowerCase().includes(banned.toLowerCase()), `${f} must not reference ${banned}`)
    }
  }
  // The decision is pure: no store at all, and it imports types, the console's pure functions, Polí's sources, the
  // pure next-owner stamp and the pure open test (lib/task-rule.ts) only.
  for (const banned of ["createDoc", "mergeDoc", "setDoc", "appendEntry", "putTask", "firebase-admin", "getDb"]) {
    assert.ok(!src("scout.ts").includes(banned), `scout.ts must not reference ${banned}`)
  }
  const imports = src("scout.ts").split("\n").filter((l) => l.startsWith("import "))
  for (const l of imports) {
    assert.ok(l.startsWith("import type ") || l.endsWith('from "./review"') || l.endsWith('from "./poli"') || l === 'import { stampNextOwner } from "../next-owner"' || l === 'import { isOpenTask } from "../task-rule"', `scout.ts imports only types, ./review, ./poli, the next-owner stamp and the open test: ${l}`)
  }
  // The stamp it borrows is itself pure: no store.
  const nextOwner = readFileSync(join(__dirname, "..", "next-owner.ts"), "utf8")
  for (const banned of ["firebase-admin", "getDb", "-server\""]) assert.ok(!nextOwner.includes(banned), `next-owner.ts must not reference ${banned}`)
  // The server writes in two places only: writeProposal and decideProposal, each one ledger transaction.
  const server = src("scout-server.ts")
  const body = (name: string) => {
    const i = server.indexOf(`export async function ${name}(`)
    assert.ok(i >= 0, `scout-server.ts has ${name}`)
    return server.slice(i, server.indexOf("\n}\n", i) + 3)
  }
  const rest = ["writeProposal", "decideProposal"].reduce((s, n) => s.replace(body(n), ""), server)
  for (const w of ["createDoc", "mergeDoc", "setDoc", "appendEntry", "putTask"]) assert.ok(!rest.includes(`.${w}(`), `scout-server.ts writes (${w}) only in writeProposal and decideProposal`)
  // No Firestore write call of any kind outside the ledger's transaction.
  for (const write of [".set(", ".add(", ".update(", ".delete(", ".create(", ".batch(", ".bulkWriter("]) {
    assert.ok(!server.includes(write), `scout-server.ts must not call ${write}`)
  }
  // The routes write only through those two.
  for (const f of ["app/api/admin/agent/scout/[id]/route.ts", "app/api/admin/agent/scout/route.ts", "app/api/cron/skill-scout/route.ts"]) {
    const route = readFileSync(join(root, f), "utf8")
    for (const w of ["createDoc", "mergeDoc", "setDoc", "appendEntry", "putTask", ".set(", ".update(", ".add(", ".delete(", "getDb"]) assert.ok(!route.includes(w), `${f} must not call ${w}`)
  }
})

test("the cron: daily in vercel.json, so the watchdog watches it, and its route records under skill-scout", () => {
  const root = join(__dirname, "..", "..")
  const crons = (JSON.parse(readFileSync(join(root, "vercel.json"), "utf8")).crons ?? []) as { path: string; schedule: string }[]
  const entry = crons.find((c) => c.path === "/api/cron/skill-scout")
  assert.ok(entry, "vercel.json lists /api/cron/skill-scout")
  assert.equal(jobOf(entry.path), "skill-scout")
  const fires = parseCron(entry.schedule)
  let perDay = 0
  for (let m = 0; m < 24 * 60; m++) if (fires(new Date(Date.parse("2026-12-14T00:00:00.000Z") + m * 60_000))) perDay++
  assert.equal(perDay, 1, "once a day")
  const route = join(root, "app", "api", "cron", "skill-scout", "route.ts")
  assert.ok(existsSync(route))
  assert.match(readFileSync(route, "utf8"), /runCronJob\("skill-scout"/)
})

// ── Slice 2: the proposals, the Scout row and its decision, the Today line, Polí's skip ─────────────────────────────

test("ids: a proposal's id is its skill, the day and a hash of its codes; the same day and codes give the same id", () => {
  const id = proposalId(INTAKE, ["reason:rejected:tone"], NOW)
  assert.match(id ?? "", /^scout-434-intake-qualification-20261214-[0-9a-f]{6}$/)
  assert.equal(proposalId(INTAKE, ["reason:rejected:tone"], "2026-12-14T23:00:00.000Z"), id)
  assert.notEqual(proposalId(INTAKE, ["reason:rejected:tone"], "2026-12-15T01:00:00.000Z"), id)
  assert.notEqual(proposalId(INTAKE, ["reason:rejected:tone", "failure:stale-run"], NOW), id)
  assert.equal(proposalId(INTAKE, ["failure:stale-run", "reason:rejected:tone"], NOW), proposalId(INTAKE, ["reason:rejected:tone", "failure:stale-run"], NOW))
  assert.equal(proposalId("Not A Skill/Name", ["reason:rejected:tone"], NOW), null)
  const c = planScout(input(threeDecisions(INTAKE, "rejected", "tone"))).propose[0]
  assert.deepEqual([c.id, c.codes], [id, ["reason:rejected:tone"]])
})

test("holds: an open Scout row for the skill blocks a second, approved or not, and open rows count against the cap", () => {
  const base = input(threeDecisions(INTAKE, "rejected", "tone"))
  for (const open of [row(), row({ status: "in_progress", decision: "approved" })]) {
    const plan = planScout({ ...base, rows: [open] })
    assert.equal(plan.propose.length, 0)
    assert.deepEqual(plan.open.map((c) => c.skill), [INTAKE])
  }
  const names = ["s-one", "s-two", "s-three", "s-four", "s-five", "s-six", "s-seven"]
  const all = names.map((n) => threeDecisions(n, "rejected", "facts"))
  const seven = input({ skills: names.map((n) => skill(n)), tasks: all.flatMap((x) => x.tasks), approvals: all.flatMap((x) => x.approvals) })
  const rows = [0, 1, 2, 3].map((i) => row({ id: `scout-o${i}`, skill: `other-${i}` }))
  const plan = planScout({ ...seven, rows })
  assert.deepEqual([plan.propose.length, plan.waiting.length], [1, 6])
})

test("holds: a row decided or closed in the last 28 days with the same codes holds; after 28 days, or with a new code, it proposes", () => {
  const r = threeDecisions(INTAKE, "rejected", "tone")
  const base = input(r)
  const closed = (days: number, decision?: "not-now") => row({ status: "completed", closedAt: ago(days), ...(decision ? { decision } : {}) })
  const held = planScout({ ...base, rows: [closed(10, "not-now")] })
  assert.deepEqual([held.propose.length, held.recent.map((c) => c.skill)], [0, [INTAKE]])
  // Closed any other way (the task drawer, close_task) holds the same.
  assert.equal(planScout({ ...base, rows: [closed(3)] }).propose.length, 0)
  assert.equal(planScout({ ...base, rows: [closed(29, "not-now")] }).propose.length, 1)
  // New evidence moves it: a failure code the closed row did not carry proposes at once.
  const f = [failed("f1", INTAKE, "stale-run"), failed("f2", INTAKE, "stale-run"), failed("f3", INTAKE, "stale-run")]
  const more = input({ tasks: [...r.tasks, ...f.map((x) => x.t)], approvals: r.approvals, entries: f.map((x) => x.e) })
  assert.equal(planScout({ ...more, rows: [closed(10, "not-now")] }).propose.length, 1)
})

test("evidence: each trigger cites its records: the approvals (newest first, three at most), the failed runs, the exam report", () => {
  const r = threeDecisions(INTAKE, "rejected", "tone", [1, 2, 3, 4])
  const f = [failed("f1", INTAKE, "stale-run", 1), failed("f2", INTAKE, "stale-run", 2), failed("f3", INTAKE, "stale-run", 3), failed("f4", INTAKE, "stale-run", 4)]
  const plan = planScout(input({ tasks: [...r.tasks, ...f.map((x) => x.t)], approvals: r.approvals, entries: f.map((x) => x.e), pins: { [INTAKE]: "abc1234" }, exams: [exam("x1", INTAKE, "abc1234", 8, 10)] }))
  const t = Object.fromEntries(plan.propose[0].triggers.map((x) => [x.kind, x]))
  assert.deepEqual(t.reason.cites?.approvals, ["appr-434-intake-qualification-tone-0", "appr-434-intake-qualification-tone-1", "appr-434-intake-qualification-tone-2"])
  assert.deepEqual(t.failure.cites?.runs?.map((x) => x.task), ["f1", "f2", "f3"])
  assert.equal(t.failure.cites?.runs?.[0].at, f[0].t.updatedAt)
  assert.deepEqual(t.exam.cites?.exam, { id: "x1", commit: "abc1234", pass: 8, cases: 10 })
})

test("the task record: the founder's row, dated a week out, with the three hand-off lines and none of his words", () => {
  const c = planScout(input(threeDecisions(INTAKE, "rejected", "tone"))).propose[0]
  const rec = scoutTaskRecord(c, FOUNDER, NOW)
  assert.deepEqual([rec.source, rec.assigned_to, rec.assigned_by, rec.status, rec.priority, rec.due_date], [SCOUT_SOURCE, FOUNDER, "Skill scout", "not_started", "medium", "2026-12-21"])
  assert.equal(newTaskProblem(rec), null, "it keeps the To do rule (lib/task-rule.ts)")
  assert.ok(hasOwner(rec.assigned_to))
  assert.match(String(rec.title), /^Improve 434-intake-qualification\? Rejected for tone 3× in 7 days/)
  assert.deepEqual(String(rec.description).split("\n").slice(-3), ["Next owner: you", "Due: 2026-12-21", "Back to a person if: it is already with you"])
  const s = rec.scout as Record<string, unknown>
  assert.deepEqual([s.proposal, s.agent_task, s.skill, s.codes], [c.id, c.id, INTAKE, ["reason:rejected:tone"]])
  assert.ok(!JSON.stringify(rec).includes("invented words"), "his reasons stay in send_approvals")
})

test("the writer: draft writes one transaction per proposal: the ledger task, three entries and the founder's row, then its reference", async () => {
  const db = new MemoryAgentDb()
  const numbered: string[] = []
  const deps = { mode: async () => "draft" as const, read: readOf(db), now: () => NOW, db, founder: async () => FOUNDER, numberTask: async (id: string) => void numbered.push(id) }
  const r = await runScoutPass(deps)
  assert.equal(r.note, "draft")
  assert.equal(r.proposed.length, 1)
  const id = r.proposed[0]
  assert.equal(db.commits, 1)
  const task = db.task(id)
  assert.deepEqual([task?.state, task?.workflow, task?.requestedBy], ["done", "skill-scout/improve", "skill:skill-scout"])
  assert.deepEqual(db.entries(id).map((e) => [e.kind, e.reasonCode ?? null, e.refs?.record ?? null]), [["task_created", null, null], ["run_started", null, null], ["routed", "improve", `crm_tasks:${id}`]])
  assert.equal(db.get<Record<string, unknown>>(TASKS, id)?.source, SCOUT_SOURCE)
  assert.deepEqual(numbered, [id])
  // The same day's re-run writes nothing: the row is open.
  const again = await runScoutPass(deps)
  assert.deepEqual([again.proposed, again.plan?.open.length, db.commits], [[], 1, 1])
})

test("the Agents page's read never writes, even in draft: only the daily pass writes proposals", async () => {
  const db = new MemoryAgentDb()
  const r = await runScoutPass({ mode: async () => "draft", read: readOf(db), now: () => NOW, db, founder: async () => FOUNDER, write: false })
  assert.deepEqual([r.note, r.proposed, r.plan?.propose.length, db.commits], ["read-only", [], 1, 0])
  const route = readFileSync(join(__dirname, "..", "..", "app", "api", "admin", "agent", "scout", "route.ts"), "utf8")
  assert.match(route, /runScoutPassLive\(\{ write: false \}\)/)
  const cron = readFileSync(join(__dirname, "..", "..", "app", "api", "cron", "skill-scout", "route.ts"), "utf8")
  assert.match(cron, /runScoutPassLive\(\)/)
})

test("the writer: no founder on the roster writes nothing", async () => {
  const db = new MemoryAgentDb()
  const r = await runScoutPass({ mode: async () => "draft", read: readOf(db), now: () => NOW, db, founder: async () => null })
  assert.deepEqual([r.note, r.proposed, db.commits], ["founder-unresolved", [], 0])
})

test("Draft can be turned on since Polí's cut-over: the switch route takes it, behind Touch ID, and the Agents page offers it", () => {
  const root = join(__dirname, "..", "..")
  const route = readFileSync(join(root, "app", "api", "admin", "agent", "controls", "route.ts"), "utf8")
  assert.match(route, /if \(body\.scoutMode === "off" \|\| body\.scoutMode === "proof" \|\| body\.scoutMode === "draft"\) change\.scoutMode = body\.scoutMode/)
  const off = { intakeMode: "off", poliMode: "off", scoutMode: "off", intakeSends: false, ask: false } as const
  assert.equal(controlsChangeLoosens({ ...off, scoutMode: "proof" }, { scoutMode: "draft" }), true)
  const ui = readFileSync(join(root, "components", "admin", "agents", "AgentsConsole.tsx"), "utf8")
  assert.doesNotMatch(ui, /disabled=\{busy \|\| m === "draft"\}/)
})

test("decisions: Approve: build it sets the row in progress, adds his comment and hand-off lines, and logs scout-approved", async () => {
  const { db, id } = await raised()
  const stored = db.get<Record<string, unknown>>(TASKS, id) ?? {}
  db.col(TASKS).set(id, { ...stored, comments: [{ id: "c0", content: "an earlier note", author_name: "Someone", author_email: "someone@example.test", created_at: ago(1) }] })
  await decideProposal(db, id, checkScoutDecision({ decision: "approve" }), ME, NOW)
  const doc = db.get<Record<string, unknown>>(TASKS, id) ?? {}
  assert.equal(doc.status, "in_progress")
  const comments = doc.comments as { id: string; content: string; author_email: string }[]
  assert.deepEqual([comments.length, comments[0].id], [2, "c0"])
  assert.deepEqual(comments[1].content.split("\n"), ["Approved: build it.", "Next owner: Coordinator", "Due: 2026-12-21", "Back to a person if: its build-sequence line is ready for your Approve"])
  assert.equal(comments[1].author_email, ME.email)
  assert.equal((doc.scout as { decision?: { kind: string } }).decision?.kind, "approved")
  // Next owner: the build coordinator, stamped through stampNextOwner as set by the founder from the admin.
  assert.deepEqual(doc.next_owner, { kind: "agent", agent: "build-coordinator", set_by: "founder", set_at: NOW, client: "admin" })
  assert.deepEqual(normalizeNextOwner(doc.next_owner), doc.next_owner)
  assert.equal(nextOwnerLabel(doc.next_owner, { founder: true }), "Coordinator")
  const did = `scout-decision-${id}`
  assert.equal(db.task(did)?.state, "done")
  assert.deepEqual(db.entries(did).map((e) => [e.kind, e.actor, e.reasonCode ?? null, e.refs?.record ?? null]), [["task_created", "founder", null, null], ["run_started", "founder", null, null], ["edit_applied", "founder", "scout-approved", `crm_tasks:${id}`]])
  // One decision per row: a second is refused.
  await assert.rejects(decideProposal(db, id, checkScoutDecision({ decision: "not-now", reason: "not-now" }), ME, NOW), refused(409))
})

test("decisions: Not now completes the row with its reason; Other needs a note", async () => {
  const { db, id } = await raised()
  await decideProposal(db, id, checkScoutDecision({ decision: "not-now", reason: "handle-myself" }), ME, NOW)
  const doc = db.get<Record<string, unknown>>(TASKS, id) ?? {}
  assert.deepEqual([doc.status, doc.completed_date], ["completed", NOW])
  assert.equal(doc.next_owner, undefined)
  assert.equal((doc.comments as { content: string }[]).at(-1)?.content, "Not now: I'll handle it.")
  assert.equal(db.entries(`scout-decision-${id}`).at(-1)?.reasonCode, "scout-handle-myself")

  const two = await raised()
  await decideProposal(two.db, two.id, checkScoutDecision({ decision: "not-now", reason: "other", note: "  after the launch  " }), ME, NOW)
  assert.equal((two.db.get<Record<string, unknown>>(TASKS, two.id)?.comments as { content: string }[]).at(-1)?.content, "Not now: Other. after the launch")
  assert.equal(two.db.entries(`scout-decision-${two.id}`).at(-1)?.reasonCode, "scout-other")

  assert.throws(() => checkScoutDecision({ decision: "not-now", reason: "other" }), refused(400))
  assert.throws(() => checkScoutDecision({ decision: "not-now" }), refused(400))
  assert.throws(() => checkScoutDecision({ decision: "ship-it" }), refused(400))
  assert.throws(() => checkScoutDecision({ decision: "approve", note: "x".repeat(1001) }), refused(400))
  assert.deepEqual(checkScoutDecision({ decision: "not-now", reason: "evidence-wrong" }), { decision: "not-now", reason: "evidence-wrong" })
})

test("decisions: refused for a row that is missing, not a true Scout row, or closed; nothing is written", async () => {
  const db = new MemoryAgentDb()
  const [poli, fake, closed, missing] = ["aaaaaa", "bbbbbb", "cccccc", "dddddd"].map((h) => `scout-${INTAKE}-20261214-${h}`)
  db.col(TASKS).set(poli, { source: "poli", status: "not_started", scout: { proposal: poli } })
  db.col(TASKS).set(fake, { source: SCOUT_SOURCE, status: "not_started", scout: { proposal: "someone-else" } })
  db.col(TASKS).set(closed, { source: SCOUT_SOURCE, status: "completed", scout: { proposal: closed, skill: INTAKE, codes: [] } })
  db.col(TASKS).set("not-a-proposal", { source: SCOUT_SOURCE, status: "not_started", scout: { proposal: "not-a-proposal" } })
  for (const [id, status] of [[missing, 404], [poli, 404], [fake, 404], [closed, 409], ["not-a-proposal", 404]] as const) {
    await assert.rejects(decideProposal(db, id, checkScoutDecision({ decision: "approve" }), ME, NOW), refused(status), id)
  }
  assert.equal(db.commits, 0)
})

test("decisions: the drawer's route is the founder's alone, for reading and deciding", () => {
  const src = readFileSync(join(__dirname, "..", "..", "app", "api", "admin", "agent", "scout", "[id]", "route.ts"), "utf8")
  for (const m of ["GET", "POST"]) assert.match(src, new RegExp(`export async function ${m}\\([^)]*\\)[^{]*\\{\\s*const auth = await requireFounder\\(`), m)
})

test("the drawer: each trigger in words with its cited records; his words clipped; nothing it did not cite", async () => {
  const { db, id } = await raised()
  const doc = db.get<Record<string, unknown>>(TASKS, id) ?? {}
  const { approvals } = threeDecisions(INTAKE, "rejected", "tone")
  const first = approvals[0] as unknown as { rejection: Record<string, unknown> }
  const long = { ...approvals[0], rejection: { ...first.rejection, reason: "w".repeat(400) } } as unknown as typeof approvals[0]
  const v = scoutDrawerView(id, doc, [long, approvals[1], approvals[2], decided("stray", "t-x", "rejected", "tone")])
  assert.deepEqual([v.id, v.skill, v.status, v.decision], [id, INTAKE, "not_started", null])
  assert.equal(v.triggers[0].words, "Rejected for tone 3× in 7 days")
  assert.deepEqual(v.triggers[0].reasons.map((x) => x.id), approvals.map((a) => a.id))
  assert.ok(v.triggers[0].reasons[0].words.length <= 281 && v.triggers[0].reasons[0].words.endsWith("…"))
  assert.ok(!JSON.stringify(v).includes("stray"))
})

test("Today: the line only in Draft; Proof and Off read no rows and add nothing", async () => {
  let reads = 0
  const rows = async () => {
    reads++
    return [row({ id: "scout-a", raisedAt: ago(0.5) })]
  }
  assert.equal(await readScoutToday(NOW, { mode: async () => "proof", rows }), null)
  assert.equal(await readScoutToday(NOW, { mode: async () => "off", rows }), null)
  assert.equal(reads, 0)
  assert.equal((await readScoutToday(NOW, { mode: async () => "draft", rows }))?.detail, "1 new proposal: improve 434-intake-qualification")
  assert.equal(await readScoutToday(NOW, { mode: async () => { throw new Error("unreadable") }, rows }), null)
})

test("Today: the scout's line, last; none with no open row; new, waiting and approved in words", () => {
  assert.equal(scoutTodayLine([], NOW), null)
  assert.equal(scoutTodayLine([row({ status: "completed", closedAt: ago(1) })], NOW), null)
  const fresh = scoutTodayLine([row({ id: "scout-a", raisedAt: ago(0.5) })], NOW)
  assert.deepEqual([fresh?.key, fresh?.tone, fresh?.title, fresh?.detail, fresh?.href, fresh?.linkLabel], ["scout", "late", "Skill scout", "1 new proposal: improve 434-intake-qualification", "/admin/todo?scout=scout-a", "Open"])
  const waiting = scoutTodayLine([row({ id: "scout-b", raisedAt: "2026-12-04T15:00:00.000Z" })], NOW)
  assert.equal(waiting?.detail, "1 proposal waiting since Dec 4: improve 434-intake-qualification")
  const approved = scoutTodayLine([row({ status: "in_progress", decision: "approved" })], NOW)
  assert.deepEqual([approved?.tone, approved?.detail], ["info", "1 approved, waiting for its build-sequence line"])
  const poli: TodayLine = { key: "poli", tone: "info", title: "Polí", detail: "No decisions waiting", href: "/admin/tasks", linkLabel: "Tasks" }
  const t = todayBrief({
    now: NOW,
    overdue: [{ queue: "agent-review", what: "drafts", waiting: 1, oldestAt: ago(2), ageHours: 30, limitHours: 24, truncated: false }],
    missed: [{ job: "some-job", schedule: "0 9 * * *", dueAt: ago(1), lastFiredAt: null }],
    unreadable: [],
    runs: { byState: {}, failures: [] },
    costs: { totalUsd: 1, byDay: [], byProperty: [], byTask: [] },
    cost24hUsd: 0.5,
    poli,
    scout: fresh,
  })
  assert.deepEqual(t.lines.map((l) => l.key), ["late", "check", "poli", "cost", "scout"])
})

test("Polí skips a true Scout row, and only a true one", () => {
  const scoutTask = (over: Partial<PoliTaskView> = {}): PoliTaskView => ({ id: "scout-r", title: "Improve x?", assigned_to: FOUNDER, due_date: "2026-12-01", status: "not_started", source: SCOUT_SOURCE, created_at: ago(10), updated_at: ago(10), scout: { proposal: "scout-r" }, ...over })
  assert.equal(routeTask(scoutTask(), NOW), null)
  assert.deepEqual(routeTask(scoutTask({ scout: { proposal: "someone-else" } }), NOW), { path: "follow-up", why: "overdue" })
  assert.deepEqual(routeTask(scoutTask({ scout: undefined }), NOW), { path: "follow-up", why: "overdue" })
  // As Polí reads it from the store: a Scout row idle seven days raises no nudge.
  const v = taskView("scout-r", { title: "Improve x?", assigned_to: FOUNDER, due_date: "2026-12-30", status: "not_started", source: SCOUT_SOURCE, scout: { proposal: "scout-r", skill: INTAKE, codes: [] }, created_at: ago(9), updated_at: ago(9) })
  assert.equal(v.scout?.proposal, "scout-r")
  const plan = planPass([v], NOW)
  assert.deepEqual([plan.raise.length, plan.held.length], [0, 0])
})

test("a Scout row is the founder's: on his list whatever its assignee, never on a staff member's", () => {
  assert.ok(FOUNDER_TODO_SOURCES.includes(SCOUT_SOURCE))
  const docs = [
    { id: "scout-r", data: { source: SCOUT_SOURCE, assigned_to: FOUNDER, status: "not_started", title: "Improve x?" } },
    { id: "scout-s", data: { source: SCOUT_SOURCE, assigned_to: "", status: "not_started", title: "Improve y?" } },
  ]
  assert.deepEqual(openTaskRows(docs, "Staff One").map((r) => r.id), [])
  assert.deepEqual(openTaskRows(docs, FOUNDER, undefined, FOUNDER_TODO_SOURCES).map((r) => r.id).sort(), ["scout-r", "scout-s"])
})

test("a Scout row is the founder's alone: no staff member sees it, even assigned to them, named as its creator, or once Approve hands it to the coordinator", async () => {
  const keys = founderRowKeys([ME.email], [FOUNDER])
  const staff: TaskViewer = { founder: false, name: "Staff One", email: "staff@example.test", keys }
  const { db, id } = await raised()
  const raisedRow: Record<string, unknown> = { id, ...db.get<Record<string, unknown>>(TASKS, id) }
  assert.ok(maySeeTask(raisedRow, { founder: true }))
  assert.ok(!maySeeTask(raisedRow, staff))
  // Assigned to them, or naming them as its creator: still his.
  assert.ok(!maySeeTask({ ...raisedRow, assigned_to: "Staff One" }, staff))
  assert.ok(!maySeeTask({ ...raisedRow, assigned_to: "", created_by: "Staff One" }, staff))
  // Approved: in progress for the build coordinator, an agent next owner, and still unseen by staff.
  await decideProposal(db, id, checkScoutDecision({ decision: "approve" }), ME, NOW)
  const approved: Record<string, unknown> = { id, ...db.get<Record<string, unknown>>(TASKS, id) }
  assert.equal(approved.status, "in_progress")
  assert.ok(maySeeTask(approved, { founder: true }))
  assert.ok(!maySeeTask(approved, staff))
  const other = { id: "t-staff", title: "Book the venue", assigned_to: "Staff One", status: "not_started" }
  assert.deepEqual(visibleTasks([raisedRow, approved, other], staff).map((r) => r.id), ["t-staff"])
  // Never handed to a teammate, open or approved.
  const founder = { assignee: FOUNDER, admin: true, founderSources: FOUNDER_TODO_SOURCES }
  assert.equal(handRefusal(raisedRow, founder)?.code, "founder-row")
  assert.equal(handRefusal(approved, founder)?.code, "founder-row")
})

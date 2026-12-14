/**
 * The skill scout, slice 1 (lib/agent/scout.ts, lib/agent/scout-server.ts; 434 build sequence V1 item 5): each
 * threshold on invented fixtures, the evidence the canon asks every recommendation to cite, the five-proposal cap, the
 * hold on Chief of Staff, the founder's six initial priorities as cases, the switch, the daily cron the watchdog reads,
 * and that the pass writes nothing and calls no model. Every name, task and word here is invented.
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
import { FAILURE_REPEATS, HELD_SKILLS, LOG_WINDOW_DAYS, MAX_OPEN_PROPOSALS, SCOUT_SKILL, planScout, scoutLine, skillOf, type ScoutInput } from "../agent/scout"
import { readScoutMode, runScoutPass } from "../agent/scout-server"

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

test("priority 6, Chief of Staff: held until Polí's cut-over, however strong the evidence, and counted", () => {
  assert.ok(HELD_SKILLS[COS])
  const f = [failed("c1", COS, "stale-run"), failed("c2", COS, "stale-run"), failed("c3", COS, "stale-run")]
  const plan = planScout(input({ tasks: f.map((x) => x.t), entries: f.map((x) => x.e) }))
  assert.equal(plan.propose.length, 0)
  assert.deepEqual(plan.held.map((c) => [c.skill, c.recommendation]), [[COS, "held"]])
  assert.match(scoutLine(plan), /1 held/)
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

test("the pass: off reads nothing; proof and draft plan and write nothing", async () => {
  let reads = 0
  const read = async () => {
    reads++
    const { tasks, approvals } = threeDecisions(INTAKE, "rejected", "tone")
    const all = input({ tasks, approvals })
    return { skills: all.skills, tasks: all.tasks, entries: all.entries, approvals: all.approvals, exams: all.exams, pins: all.pins }
  }
  const off = await runScoutPass({ mode: async () => "off", read, now: () => NOW })
  assert.deepEqual([off.mode, off.note, reads], ["off", "off", 0])
  const proof = await runScoutPass({ mode: async () => "proof", read, now: () => NOW })
  assert.deepEqual([proof.mode, proof.note, proof.plan?.propose.length, reads], ["proof", "proof", 1, 1])
  // Draft writes nothing in slice 1: its writes come with slice 2, and Draft itself waits for Polí's cut-over.
  const draft = await runScoutPass({ mode: async () => "draft", read, now: () => NOW })
  assert.deepEqual([draft.mode, draft.note, draft.plan?.propose.length], ["draft", "draft-not-built", 1])
})

test("guardrail: the scout's code calls no model, sends nothing and has no write path", () => {
  const src = (f: string) => readFileSync(join(__dirname, "..", "agent", f), "utf8")
  for (const f of ["scout.ts", "scout-server.ts"]) {
    for (const banned of ["ai-gateway", "from \"ai\"", "generateText", "send-email", "sendApprovedEmail", "resend", "googleapis", "createDoc", "appendEntry", "putTask", "ledger-server", "runTransaction"]) {
      assert.ok(!src(f).toLowerCase().includes(banned.toLowerCase()), `${f} must not reference ${banned}`)
    }
  }
  // The reads: no Firestore write call of any kind.
  for (const write of [".set(", ".add(", ".update(", ".delete(", ".create(", ".batch(", ".bulkWriter("]) {
    assert.ok(!src("scout-server.ts").includes(write), `scout-server.ts must not call ${write}`)
  }
  // The decision is pure: it imports types, and the console's own pure functions, only.
  const imports = src("scout.ts").split("\n").filter((l) => l.startsWith("import "))
  for (const l of imports) assert.ok(l.startsWith("import type ") || l.endsWith('from "./review"'), `scout.ts imports only types and ./review: ${l}`)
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

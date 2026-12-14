/**
 * The skill scout, slice 1: the pass, in proof (434 build sequence V1 item 5; plan approved by the founder 2026-12-14).
 * Rules only: no model call, no send, no write. A daily cron (`skill-scout`) and the Agents page run it.
 *
 * Canon (item 5, amended 2026-10-30): "For each, it recommends exactly one of: improve an existing skill, propose a new
 * skill, or keep gathering evidence. Each recommendation cites real executions, failures, tests, missing safeguards and
 * the designated owner. … Never auto-promote or deploy a skill."
 *
 * It reads the one log (lib/agent/ledger.ts) and decides, per skill, from three thresholds:
 *  - `reason`: one of the founder's reasons that marks a draft's fault, three or more times in seven days, on that
 *    skill's drafts. The grouping and the threshold are the Agents page's own (lib/agent/review.ts `groupReasons`,
 *    `RULE_REPEATS`), matched to a skill through each approval's task. His own calls (not now, I'll handle it myself,
 *    spam, other) are not a skill's fault and never count.
 *  - `failure`: one failure code three or more times in LOG_WINDOW_DAYS, on that skill's tasks. A failure is what the
 *    console calls one (lib/agent/review.ts `runSummary`): a task that ended failed or needing a person, with the code
 *    of its last ledger entry.
 *  - `exam`: the latest finished exam on the skill's pinned version failed a case.
 * A skill that crosses one is a candidate. It is proposed ("improve") only when its evidence is whole: runs in the
 * window, its failures, tests or evals, the missing safeguard and an owner in the skill index. Missing any, it keeps
 * gathering evidence and says which. "Propose a new skill" needs the discovery evidence on Drive: the Drive bridge
 * (slice 3) brings it, after Polí's cut-over.
 *
 * Guardrails: at most MAX_OPEN_PROPOSALS open at once, the rest wait, counted; a held skill (HELD_SKILLS) is counted
 * and never proposed. In this slice nothing is written in any mode: the proposals, the Today line and the Scout row come
 * with slice 2, and Draft waits for Polí's cut-over.
 *
 * Pure. lib/agent/scout-server.ts reads.
 */
import type { AgentTask, LedgerEntry } from "./ledger"
import type { StoredExamReport } from "./exam-reports"
import { RULE_REPEATS, WEEK_MS, groupReasons, runSummary, type StoredApproval } from "./review"

export const SCOUT_SKILL = "skill-scout"
/** How far back the pass reads the one log: runs, failures and exams. */
export const LOG_WINDOW_DAYS = 28
export const LOG_WINDOW_MS = LOG_WINDOW_DAYS * 24 * 60 * 60 * 1000
/** The same code this many times in the window makes a failure a candidate. */
export const FAILURE_REPEATS = 3
/** At most this many open proposals at once (the plan's "no flood" guardrail). */
export const MAX_OPEN_PROPOSALS = 5
/** Runs cited per recommendation, newest first. */
export const CITED_RUNS = 3

/**
 * The reasons that mark a draft's fault, by decision. The rest are the founder's own calls on timing, ownership or spam
 * (lib/agent/review.ts REASON_CODES) and say nothing about the skill.
 */
export const FAULT_REASONS: Record<"approved" | "rejected", readonly string[]> = {
  approved: ["edited"],
  rejected: ["tone", "facts", "routing"],
}

/**
 * Skills the scout counts but never proposes, and why. Chief of Staff runs Polí, whose two clean weeks end at the
 * cut-over; nothing is proposed for it before then (plan 2026-12-14, guardrails). Removed by a pull request after the
 * cut-over, when Draft is turned on.
 */
export const HELD_SKILLS: Record<string, string> = {
  "chief-of-staff": "polis-clean-weeks",
}

export const EVIDENCE = ["executions", "failures", "tests", "safeguards", "owner"] as const
export type EvidenceKind = (typeof EVIDENCE)[number]

export interface ScoutSkill {
  /** The skill's name in the skill index (03 Skills/skills-index.json). */
  name: string
  owner: string | null
  /** Exam suites the index lists for it. */
  examSuites: number
}

export interface ScoutInput {
  now: string
  /** The skill index. */
  skills: ScoutSkill[]
  /** Agent tasks changed in the window. */
  tasks: AgentTask[]
  /** Their ledger entries in the window. */
  entries: LedgerEntry[]
  /** Recent drafts, decided or not; only decisions in the last seven days count. */
  approvals: StoredApproval[]
  /** Recent exam reports. */
  exams: StoredExamReport[]
  /** Each pinned skill's commit (agent_skills); a skill not here follows main and has no pinned version to fail. */
  pins: Record<string, string | null>
  /** Proposals already open (slice 2 writes them); none in slice 1. */
  openProposals?: number
}

export interface ScoutTrigger {
  kind: "reason" | "failure" | "exam"
  /** `approved:edited`, `rejected:tone`; a failure code; `exam-failed`. */
  code: string
  count: number
  windowDays: number
  /** The founder's words, newest first, at most three: what a proposed rule quotes. Reasons only. */
  examples?: string[]
}

export interface ScoutCandidate {
  skill: string
  recommendation: "improve" | "keep-gathering" | "held"
  triggers: ScoutTrigger[]
  evidence: {
    /** Runs in the window, newest first, at most CITED_RUNS: when, and the task id. */
    executions: { at: string; task: string }[]
    runs: number
    failures: number
    tests: { suites: number; latest: { pass: number; cases: number; commit: string } | null }
    /** What is missing, as a short code per trigger: the rule, check or exam case a fix would add. */
    safeguards: string[]
    owner: string | null
  }
  /** The evidence still missing; empty when it is whole. */
  missing: EvidenceKind[]
  /** Why a held skill is held. */
  held?: string
}

export interface ScoutPlan {
  at: string
  /** Would be proposed, within the cap. */
  propose: ScoutCandidate[]
  /** Whole evidence, waiting for room under the cap. */
  waiting: ScoutCandidate[]
  /** Crossed a threshold, but the evidence is not whole. */
  gathering: ScoutCandidate[]
  held: ScoutCandidate[]
}

/** The skill a task belongs to: its workflow's first part ("434-intake-qualification/draft"). */
export function skillOf(workflow: string): string {
  const i = workflow.indexOf("/")
  return i < 0 ? workflow : workflow.slice(0, i)
}

const finished = (r: StoredExamReport) => r.finishedAt ?? r.updatedAt
const latestDone = (reports: StoredExamReport[]) =>
  reports.filter((r) => r.status === "done" && r.totals && r.totals.cases > 0).sort((a, b) => finished(b).localeCompare(finished(a)))[0]

export function planScout(input: ScoutInput): ScoutPlan {
  const now = Date.parse(input.now)
  const since = now - LOG_WINDOW_MS
  const index = new Map(input.skills.map((s) => [s.name, s]))
  const tasksBySkill = new Map<string, AgentTask[]>()
  for (const t of input.tasks) {
    const s = skillOf(t.workflow)
    tasksBySkill.set(s, [...(tasksBySkill.get(s) ?? []), t])
  }
  const skillOfTask = new Map(input.tasks.map((t) => [t.id, skillOf(t.workflow)]))
  const entriesByTask = new Map<string, LedgerEntry[]>()
  for (const e of input.entries) entriesByTask.set(e.taskId, [...(entriesByTask.get(e.taskId) ?? []), e])
  const examsBySkill = new Map<string, StoredExamReport[]>()
  for (const r of input.exams) examsBySkill.set(r.skill, [...(examsBySkill.get(r.skill) ?? []), r])

  const names = new Set<string>([...tasksBySkill.keys(), ...input.skills.map((s) => s.name), ...examsBySkill.keys()])
  const candidates: ScoutCandidate[] = []
  for (const name of [...names].sort()) {
    const tasks = tasksBySkill.get(name) ?? []
    const triggers: ScoutTrigger[] = []

    // Reasons, through each approval's task.
    const mine = input.approvals.filter((a) => skillOfTask.get(a.taskId) === name)
    for (const g of groupReasons(mine, input.now)) {
      if (g.count < RULE_REPEATS || !FAULT_REASONS[g.decision].includes(g.code)) continue
      triggers.push({ kind: "reason", code: `${g.decision}:${g.code}`, count: g.count, windowDays: WEEK_MS / 86_400_000, examples: g.examples })
    }

    // Failure codes, as the console reads failures.
    const failures = runSummary(tasks, tasks.flatMap((t) => entriesByTask.get(t.id) ?? [])).failures.filter((f) => Date.parse(f.at) >= since)
    const byCode = new Map<string, number>()
    for (const f of failures) byCode.set(f.reasonCode ?? "no-code", (byCode.get(f.reasonCode ?? "no-code") ?? 0) + 1)
    for (const [code, count] of [...byCode].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      if (count >= FAILURE_REPEATS) triggers.push({ kind: "failure", code, count, windowDays: LOG_WINDOW_DAYS })
    }

    // The latest finished exam on the pinned version.
    const reports = examsBySkill.get(name) ?? []
    const pin = input.pins[name]
    const onPin = pin ? latestDone(reports.filter((r) => r.commit === pin)) : undefined
    if (onPin?.totals && onPin.totals.pass < onPin.totals.cases) triggers.push({ kind: "exam", code: "exam-failed", count: onPin.totals.cases - onPin.totals.pass, windowDays: LOG_WINDOW_DAYS })

    if (!triggers.length) continue

    const runs = tasks.filter((t) => Date.parse(t.createdAt) >= since).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const latest = latestDone(reports)
    const entry = index.get(name)
    const evidence: ScoutCandidate["evidence"] = {
      executions: runs.slice(0, CITED_RUNS).map((t) => ({ at: t.createdAt, task: t.id })),
      runs: runs.length,
      failures: triggers.reduce((n, t) => n + t.count, 0),
      tests: { suites: entry?.examSuites ?? 0, latest: latest?.totals ? { pass: latest.totals.pass, cases: latest.totals.cases, commit: latest.commit } : null },
      safeguards: triggers.map((t) => (t.kind === "reason" ? `rule:${t.code}` : t.kind === "failure" ? `check:${t.code}` : `exam:${pin}`)),
      owner: entry?.owner ?? null,
    }
    const have: Record<EvidenceKind, boolean> = {
      executions: evidence.runs > 0,
      failures: evidence.failures > 0,
      tests: evidence.tests.suites > 0 || evidence.tests.latest !== null,
      safeguards: evidence.safeguards.length > 0,
      owner: !!evidence.owner,
    }
    const missing = EVIDENCE.filter((k) => !have[k])
    const held = HELD_SKILLS[name]
    candidates.push({ skill: name, recommendation: held ? "held" : missing.length ? "keep-gathering" : "improve", triggers, evidence, missing, ...(held ? { held } : {}) })
  }

  const improve = candidates.filter((c) => c.recommendation === "improve").sort((a, b) => b.evidence.failures - a.evidence.failures || a.skill.localeCompare(b.skill))
  const room = Math.max(0, MAX_OPEN_PROPOSALS - (input.openProposals ?? 0))
  return {
    at: input.now,
    propose: improve.slice(0, room),
    waiting: improve.slice(room),
    gathering: candidates.filter((c) => c.recommendation === "keep-gathering"),
    held: candidates.filter((c) => c.recommendation === "held"),
  }
}

/** One line for the cron's record and the Agents page. */
export function scoutLine(plan: ScoutPlan): string {
  const parts = [`would propose ${plan.propose.length}`]
  if (plan.waiting.length) parts.push(`${plan.waiting.length} waiting`)
  parts.push(`${plan.gathering.length} gathering evidence`)
  if (plan.held.length) parts.push(`${plan.held.length} held`)
  return parts.join(", ")
}

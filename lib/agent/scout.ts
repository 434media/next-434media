/**
 * The skill scout (434 build sequence V1 item 5; plan approved by the founder 2026-12-14). Slice 1 is the pass, in
 * proof; slice 2 adds the proposals, the Scout row in To do and its decision, the Today line and Polí's skip of Scout
 * rows. Rules only: no model call, no send. A daily cron (`skill-scout`) runs it; the Agents page reads it.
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
 * and never proposed.
 *
 * Slice 2. In draft, each proposal becomes one founder-owned To do row (`source: "skill-scout"`), with a fixed id
 * (`proposalId`), so nothing repeats: a skill with an open Scout row gets no second one, and a row decided or closed
 * in the last HOLD_DAYS with the same codes holds; a new code is new evidence and proposes at once. The row carries
 * ids, codes and counts only (`scout`): the founder's own words stay on the drafts he decided (`send_approvals`), and
 * only his drawer reads them. He decides in that drawer: **Approve: build it** (the row stays open for the build
 * coordinator, who gives it its own place in the build sequence first) or **Not now**, with a reason (the row closes).
 * Draft waits for Polí's cut-over: until then the switch refuses it and the pass writes nothing.
 *
 * Pure. lib/agent/scout-server.ts reads and writes.
 */
import type { AgentTask, LedgerEntry } from "./ledger"
import type { StoredExamReport } from "./exam-reports"
import type { TodayLine } from "./today"
import { RULE_REPEATS, WEEK_MS, groupReasons, runSummary, type StoredApproval } from "./review"
import { SCOUT_SOURCE } from "./poli"
import { stampNextOwner } from "../next-owner"

export const SCOUT_SKILL = "skill-scout"
/** How far back the pass reads the one log: runs, failures and exams. */
export const LOG_WINDOW_DAYS = 28
export const LOG_WINDOW_MS = LOG_WINDOW_DAYS * 24 * 60 * 60 * 1000
/** The same code this many times in the window makes a failure a candidate. */
export const FAILURE_REPEATS = 3
/** At most this many open proposals at once (the plan's "no flood" guardrail). */
export const MAX_OPEN_PROPOSALS = 5
/** Runs cited per recommendation, newest first; also the records cited per trigger. */
export const CITED_RUNS = 3
/** Who writes a proposal, in the ledger's actor form. */
export const SCOUT_ACTOR = `skill:${SCOUT_SKILL}`
export const SCOUT_OBJECTIVE = "scout-proposal"
export const SCOUT_DECISION_OBJECTIVE = "scout-decision"
/** A row decided or closed this recently, with the same codes, holds: it is not proposed again. */
export const HOLD_DAYS = 28
/** A proposal's due date: this many days after it is raised (the Process Log wants every row dated). */
export const PROPOSAL_DUE_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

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
  /** The Scout rows on To do, open and closed (lib/agent/scout-server.ts readScoutRows): the holds and the cap. */
  rows?: ScoutRowView[]
  /** Overrides the count of open Scout rows against the cap. */
  openProposals?: number
}

export interface ScoutTrigger {
  kind: "reason" | "failure" | "exam"
  /** `approved:edited`, `rejected:tone`; a failure code; `exam-failed`. */
  code: string
  count: number
  windowDays: number
  /** The founder's words, newest first, at most three: what a proposed rule quotes. Reasons only. Never stored. */
  examples?: string[]
  /** The records it rests on, by id: the decided drafts, the failed runs, the exam report. */
  cites?: {
    approvals?: string[]
    runs?: { task: string; at: string }[]
    exam?: { id: string; commit: string; pass: number; cases: number }
  }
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
  /** A recommendation to improve: its trigger codes (`reason:rejected:tone`, `failure:stale-run`) and its fixed id. */
  codes?: string[]
  id?: string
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
  /** Whole evidence, but the skill already has a Scout row open on To do. */
  open: ScoutCandidate[]
  /** Whole evidence, but a row with the same codes was decided or closed in the last HOLD_DAYS. */
  recent: ScoutCandidate[]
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
      // The decided drafts it rests on, newest first, by the same rule groupReasons reads them.
      const cited = mine
        .map((a) => ({ a, d: a.approval ?? a.rejection }))
        .filter(({ a, d }) => !!d && (a.approval ? "approved" : "rejected") === g.decision && d.reasonCode === g.code && Date.parse(d.at) >= now - WEEK_MS)
        .sort((x, y) => (y.d?.at ?? "").localeCompare(x.d?.at ?? ""))
        .slice(0, CITED_RUNS)
        .map(({ a }) => a.id)
      triggers.push({ kind: "reason", code: `${g.decision}:${g.code}`, count: g.count, windowDays: WEEK_MS / 86_400_000, examples: g.examples, cites: { approvals: cited } })
    }

    // Failure codes, as the console reads failures.
    const failures = runSummary(tasks, tasks.flatMap((t) => entriesByTask.get(t.id) ?? [])).failures.filter((f) => Date.parse(f.at) >= since)
    const byCode = new Map<string, number>()
    for (const f of failures) byCode.set(f.reasonCode ?? "no-code", (byCode.get(f.reasonCode ?? "no-code") ?? 0) + 1)
    for (const [code, count] of [...byCode].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      if (count < FAILURE_REPEATS) continue
      const runs = failures.filter((f) => (f.reasonCode ?? "no-code") === code).slice(0, CITED_RUNS).map((f) => ({ task: f.taskId, at: f.at }))
      triggers.push({ kind: "failure", code, count, windowDays: LOG_WINDOW_DAYS, cites: { runs } })
    }

    // The latest finished exam on the pinned version.
    const reports = examsBySkill.get(name) ?? []
    const pin = input.pins[name]
    const onPin = pin ? latestDone(reports.filter((r) => r.commit === pin)) : undefined
    if (onPin?.totals && onPin.totals.pass < onPin.totals.cases) {
      const examCite = { id: onPin.id, commit: onPin.commit, pass: onPin.totals.pass, cases: onPin.totals.cases }
      triggers.push({ kind: "exam", code: "exam-failed", count: onPin.totals.cases - onPin.totals.pass, windowDays: LOG_WINDOW_DAYS, cites: { exam: examCite } })
    }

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
  // The holds: an open row for the skill, or a row with the same codes decided or closed in the last HOLD_DAYS.
  const rows = input.rows ?? []
  const openRows = rows.filter(isOpenRow)
  const fresh: ScoutCandidate[] = []
  const open: ScoutCandidate[] = []
  const recent: ScoutCandidate[] = []
  const unnamed: ScoutCandidate[] = []
  for (const c of improve) {
    const codes = triggerCodes(c.triggers)
    const id = proposalId(c.skill, codes, input.now)
    const withId: ScoutCandidate = { ...c, codes, ...(id ? { id } : {}) }
    if (!id) unnamed.push({ ...withId, recommendation: "held", held: "skill-name" })
    else if (openRows.some((r) => r.skill === c.skill)) open.push(withId)
    else if (rows.some((r) => r.skill === c.skill && !isOpenRow(r) && heldSince(r, now) && codes.every((k) => r.codes.includes(k)))) recent.push(withId)
    else fresh.push(withId)
  }
  const room = Math.max(0, MAX_OPEN_PROPOSALS - (input.openProposals ?? openRows.length))
  return {
    at: input.now,
    propose: fresh.slice(0, room),
    waiting: fresh.slice(room),
    gathering: candidates.filter((c) => c.recommendation === "keep-gathering"),
    held: [...candidates.filter((c) => c.recommendation === "held"), ...unnamed],
    open,
    recent,
  }
}

/** Whether a closed row still holds: closed within HOLD_DAYS. */
const heldSince = (r: ScoutRowView, now: number) => {
  const at = r.closedAt ? Date.parse(r.closedAt) : NaN
  return Number.isFinite(at) && now - at < HOLD_DAYS * DAY_MS
}

/** One line for the cron's record and the Agents page. */
export function scoutLine(plan: ScoutPlan): string {
  const parts = [`would propose ${plan.propose.length}`]
  if (plan.waiting.length) parts.push(`${plan.waiting.length} waiting`)
  if (plan.open?.length) parts.push(`${plan.open.length} on To do`)
  if (plan.recent?.length) parts.push(`${plan.recent.length} decided in the last ${HOLD_DAYS} days`)
  parts.push(`${plan.gathering.length} gathering evidence`)
  if (plan.held.length) parts.push(`${plan.held.length} held`)
  return parts.join(", ")
}

// ── Slice 2: the Scout row ───────────────────────────────────────────────────────────────────────────────────────────

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined)
/** YYYY-MM-DD, as tasks store a due date. */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** A stored time (ISO string, Date, Firestore Timestamp) as ISO, or null. */
function isoOf(v: unknown): string | null {
  if (!v) return null
  if (typeof v === "string") return Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null
  const o = v as { toDate?: () => Date; _seconds?: number; seconds?: number }
  if (typeof o.toDate === "function") return isoOf(o.toDate())
  const sec = typeof o._seconds === "number" ? o._seconds : o.seconds
  return typeof sec === "number" ? new Date(sec * 1000).toISOString() : null
}

/** A trigger in plain words: what crossed the line, how many times, in how many days. */
export function triggerWords(t: { kind: string; code: string; count: number; windowDays: number }): string {
  if (t.kind === "reason") {
    const [decision, code] = t.code.split(":")
    return `${decision === "approved" && code === "edited" ? "Edited, then approved" : `Rejected for ${code}`} ${t.count}× in ${t.windowDays} days`
  }
  if (t.kind === "exam") return `${t.count} exam case${t.count === 1 ? "" : "s"} fail on the pinned version`
  return `Failed, ${t.code}, ${t.count}× in ${t.windowDays} days`
}

/** A trigger's code as a row stores it, kind first: `reason:rejected:tone`, `failure:stale-run`, `exam:exam-failed`. */
export const triggerCodes = (triggers: Pick<ScoutTrigger, "kind" | "code">[]): string[] => triggers.map((t) => `${t.kind}:${t.code}`).sort()

const SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/
const PROPOSAL_ID = /^scout-[a-z0-9][a-z0-9-]{0,99}-\d{8}-[0-9a-f]{6}$/

/** FNV-1a, 32 bits, as six hex characters: short, stable, and needs no crypto module. */
function hash6(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0").slice(0, 6)
}

/**
 * A proposal's fixed id: `scout-<skill>-<YYYYMMDD>-<hash of its sorted codes>`, the day in UTC. The same skill, day and
 * codes give the same id, so a second pass that day finds the row and writes nothing. Null for a skill whose name is
 * not a slug: it cannot be written.
 */
export function proposalId(skill: string, codes: readonly string[], now: string): string | null {
  if (!SKILL_SLUG.test(skill)) return null
  const day = new Date(now).toISOString().slice(0, 10).replace(/-/g, "")
  return `scout-${skill}-${day}-${hash6([...codes].sort().join("|"))}`
}

export const isProposalId = (id: string): boolean => PROPOSAL_ID.test(id)

/** A Scout row as the pass, the holds and Today read it: ids, codes, a status and dates. */
export interface ScoutRowView {
  id: string
  ref?: string
  skill: string
  codes: string[]
  status: string
  raisedAt: string | null
  /** When it was completed or deferred; null while it is open. */
  closedAt: string | null
  /** His decision in the Scout drawer. A row closed any other way has none, and holds the same. */
  decision?: "approved" | "not-now"
}

const CLOSED_ROW = new Set(["completed", "deferred"])
export const isOpenRow = (r: Pick<ScoutRowView, "status">): boolean => !CLOSED_ROW.has(r.status)

/** A stored task as a Scout row, or null when it is not one the scout wrote: its source, and a proposal that is its id. */
export function scoutRowView(id: string, d: Record<string, unknown>): ScoutRowView | null {
  const s = isObject(d.scout) ? d.scout : null
  if (d.source !== SCOUT_SOURCE || !s || s.proposal !== id) return null
  const status = str(d.status) ?? "not_started"
  const decision = isObject(s.decision) ? s.decision.kind : undefined
  return {
    id,
    ...(str(d.ref) ? { ref: str(d.ref) } : {}),
    skill: str(s.skill) ?? "",
    codes: Array.isArray(s.codes) ? s.codes.filter((c): c is string => typeof c === "string") : [],
    status,
    raisedAt: isoOf(d.created_at),
    closedAt: CLOSED_ROW.has(status) ? (isoOf(d.completed_date) ?? isoOf(d.updated_at) ?? isoOf(d.created_at)) : null,
    ...(decision === "approved" || decision === "not-now" ? { decision } : {}),
  }
}

/**
 * The founder's To do row for a proposal (`crm_tasks`, under the proposal's id). Its words come from the rules, never a
 * model, and it carries none of his: `scout` holds ids, codes and counts only. Due PROPOSAL_DUE_DAYS out; the
 * description ends with the three hand-off lines (Chief of Staff SOP §3, 1.6.1).
 */
export function scoutTaskRecord(c: ScoutCandidate, founder: string, now: string): Record<string, unknown> {
  if (!c.id || !c.codes) throw new Error(`the proposal for ${c.skill} has no id`)
  const due = dayOf(Date.parse(now) + PROPOSAL_DUE_DAYS * DAY_MS)
  const ev = c.evidence
  const tests = ev.tests.latest ? `latest exam ${ev.tests.latest.pass}/${ev.tests.latest.cases}` : plural(ev.tests.suites, "exam suite")
  const what = `${c.triggers.map(triggerWords).join("; ")}. ${plural(ev.runs, "run")} in ${LOG_WINDOW_DAYS} days; ${tests}; owner ${ev.owner ?? "none named"}. Raised by the skill scout's rule pass (no model). Decide in its drawer on To do: Approve: build it, or Not now.`
  return {
    title: clip(`Improve ${c.skill}? ${triggerWords(c.triggers[0])}${c.triggers.length > 1 ? `, and ${c.triggers.length - 1} more` : ""}`, 160),
    description: [what, "", "Next owner: you", `Due: ${due}`, "Back to a person if: it is already with you"].join("\n"),
    assigned_to: founder,
    assigned_by: "Skill scout",
    status: "not_started",
    priority: "medium",
    due_date: due,
    source: SCOUT_SOURCE,
    scout: {
      proposal: c.id,
      skill: c.skill,
      codes: c.codes,
      triggers: c.triggers.map((t) => ({ kind: t.kind, code: t.code, count: t.count, window_days: t.windowDays, ...(t.cites ? { cites: t.cites } : {}) })),
      evidence: {
        runs: ev.runs,
        failures: ev.failures,
        executions: ev.executions,
        tests: ev.tests,
        safeguards: ev.safeguards,
        owner: ev.owner,
      },
      agent_task: c.id,
    },
    created_at: now,
    updated_at: now,
  }
}

// ── Slice 2: his decision ────────────────────────────────────────────────────────────────────────────────────────────

/** Refused input or state, with the status the route answers: 400 unusable, 404 not a proposal, 409 not open to it. */
export class ScoutRefused extends Error {
  readonly status: 400 | 404 | 409
  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message)
    this.name = "ScoutRefused"
    this.status = status
  }
}

/** Not now's reasons, as the drawer words them. */
export const NOT_NOW_REASONS = { "not-now": "Not now", "handle-myself": "I'll handle it", "evidence-wrong": "The evidence is wrong", other: "Other" } as const
export type NotNowReason = keyof typeof NOT_NOW_REASONS
export type ScoutDecision = { decision: "approve"; note?: string } | { decision: "not-now"; reason: NotNowReason; note?: string }
/** His note's longest length, in characters. */
export const NOTE_MAX = 1000

/** A decision as the drawer sends it, checked. Other needs a note. Throws ScoutRefused (400). */
export function checkScoutDecision(body: unknown): ScoutDecision {
  if (!isObject(body)) throw new ScoutRefused("Send a decision: approve or not-now")
  for (const k of Object.keys(body)) if (!["decision", "reason", "note"].includes(k)) throw new ScoutRefused(`${k} is not accepted`)
  let note: string | undefined
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== "string") throw new ScoutRefused("The note must be text")
    const n = body.note.trim()
    if (n.length > NOTE_MAX) throw new ScoutRefused(`The note must be at most ${NOTE_MAX} characters`)
    if (n) note = n
  }
  if (body.decision === "approve") {
    if (body.reason !== undefined) throw new ScoutRefused("Approve takes no reason")
    return note ? { decision: "approve", note } : { decision: "approve" }
  }
  if (body.decision === "not-now") {
    if (typeof body.reason !== "string" || !Object.prototype.hasOwnProperty.call(NOT_NOW_REASONS, body.reason)) {
      throw new ScoutRefused("Not now needs a reason: not-now, handle-myself, evidence-wrong or other")
    }
    const reason = body.reason as NotNowReason
    if (reason === "other" && !note) throw new ScoutRefused("Other needs a note")
    return note ? { decision: "not-now", reason, note } : { decision: "not-now", reason }
  }
  throw new ScoutRefused("The decision must be approve or not-now")
}

/** The ledger's reason code for a decision. */
export const decisionCode = (d: ScoutDecision): string => (d.decision === "approve" ? "scout-approved" : `scout-${d.reason}`)

/** Why a row cannot take a decision now, or null when it can: a true Scout row, open, and not yet decided. */
export function scoutRowRefusal(id: string, doc: Record<string, unknown> | null): ScoutRefused | null {
  const r = isProposalId(id) && doc ? scoutRowView(id, doc) : null
  if (!r) return new ScoutRefused("No skill scout proposal has that id", 404)
  if (!isOpenRow(r)) return new ScoutRefused("This proposal is closed", 409)
  if (r.decision) return new ScoutRefused("This proposal is already decided", 409)
  return null
}

/** Who acts next on an approved proposal: the build coordinator, by its reserved id (lib/next-owner.ts). */
export const SCOUT_BUILDER = "build-coordinator"

/**
 * What a decision writes on the row, from the row as stored now (so every comment stays): Approve sets it in progress
 * for the build coordinator, with the three hand-off lines and `next_owner` stamped for it (lib/next-owner.ts
 * stampNextOwner: set by the founder, from the admin), so his To do shows who moves it next and the coordinator's
 * queue (my_open_tasks, next_owner agent build-coordinator) lists it; Not now completes it with its reason. His note,
 * if any, is in his comment, on his own task.
 */
export function decisionPatch(doc: Record<string, unknown>, d: ScoutDecision, who: { name: string; email: string }, now: string): Record<string, unknown> {
  const due = dayOf(Date.parse(now) + PROPOSAL_DUE_DAYS * DAY_MS)
  const content =
    d.decision === "approve"
      ? ["Approved: build it.", ...(d.note ? [d.note] : []), "Next owner: Coordinator", `Due: ${due}`, "Back to a person if: its build-sequence line is ready for your Approve"].join("\n")
      : `Not now: ${NOT_NOW_REASONS[d.reason]}.${d.note ? ` ${d.note}` : ""}`
  const comment = { id: `scout-${d.decision}-${Date.parse(now)}`, content, author_name: who.name?.trim() || who.email, author_email: who.email, created_at: now, mentions: [] as string[] }
  const comments = [...(Array.isArray(doc.comments) ? doc.comments : []), comment]
  const scout = { ...(isObject(doc.scout) ? doc.scout : {}), decision: { kind: d.decision === "approve" ? "approved" : "not-now", ...(d.decision === "not-now" ? { reason: d.reason } : {}), at: now, by: "founder" } }
  if (d.decision !== "approve") return { status: "completed", completed_date: now, scout, comments }
  const next_owner = stampNextOwner({ kind: "agent", agent: SCOUT_BUILDER }, { actor: "founder", at: now, client: "admin" })
  return { status: "in_progress", next_owner, scout, comments }
}

// ── Slice 2: the drawer ──────────────────────────────────────────────────────────────────────────────────────────────

/** His words, as the drawer shows them: clipped to this many characters. */
export const WORDS_MAX = 280

export interface ScoutDrawer {
  id: string
  ref?: string
  title: string
  status: string
  skill: string
  raisedAt: string | null
  due?: string
  decision: { kind: "approved" | "not-now"; reason?: string; at?: string } | null
  triggers: {
    kind: string
    code: string
    count: number
    windowDays: number
    words: string
    reasons: { id: string; decision: "approved" | "rejected"; code: string; at: string; words: string }[]
    runs: { task: string; at: string }[]
    exam: { id: string; commit: string; pass: number; cases: number } | null
  }[]
  evidence: { runs: number; failures: number; suites: number; latest: { pass: number; cases: number; commit: string } | null; safeguards: string[]; owner: string | null }
}

/** The approvals a row cites, by id: what the drawer reads from `send_approvals`. */
export function citedApprovals(doc: Record<string, unknown>): string[] {
  const s = isObject(doc.scout) ? doc.scout : {}
  const triggers = Array.isArray(s.triggers) ? s.triggers : []
  const ids = triggers.flatMap((t) => (isObject(t) && isObject(t.cites) && Array.isArray(t.cites.approvals) ? t.cites.approvals : []))
  return [...new Set(ids.filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9_.:~-]{1,200}$/.test(x)))]
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)

/**
 * The Scout drawer: the row, each trigger in words with the records it cites (his reasons in his words, clipped; the
 * failed runs; the exam), and the evidence. Only what the row cites is shown, whatever else is passed in.
 */
export function scoutDrawerView(id: string, doc: Record<string, unknown>, approvals: StoredApproval[]): ScoutDrawer {
  const r = scoutRowView(id, doc)
  if (!r) throw new ScoutRefused("No skill scout proposal has that id", 404)
  const s = doc.scout as Record<string, unknown>
  const byId = new Map(approvals.map((a) => [a.id, a]))
  const triggers = (Array.isArray(s.triggers) ? s.triggers : []).filter(isObject).map((t) => {
    const cites = isObject(t.cites) ? t.cites : {}
    const ids = Array.isArray(cites.approvals) ? cites.approvals.filter((x): x is string => typeof x === "string").slice(0, CITED_RUNS) : []
    const reasons = ids.flatMap((aid) => {
      const a = byId.get(aid)
      const d = a?.approval ?? a?.rejection
      if (!a || !d) return []
      return [{ id: aid, decision: a.approval ? ("approved" as const) : ("rejected" as const), code: d.reasonCode, at: d.at, words: clip(d.reason ?? "", WORDS_MAX) }]
    })
    const runs = (Array.isArray(cites.runs) ? cites.runs : []).filter(isObject).slice(0, CITED_RUNS).flatMap((x) => (str(x.task) && str(x.at) ? [{ task: x.task as string, at: x.at as string }] : []))
    const e = isObject(cites.exam) ? cites.exam : null
    const exam = e && str(e.id) && str(e.commit) ? { id: e.id as string, commit: e.commit as string, pass: num(e.pass), cases: num(e.cases) } : null
    const base = { kind: str(t.kind) ?? "", code: str(t.code) ?? "", count: num(t.count), windowDays: num(t.window_days) }
    return { ...base, words: triggerWords(base), reasons, runs, exam }
  })
  const ev = isObject(s.evidence) ? s.evidence : {}
  const tests = isObject(ev.tests) ? ev.tests : {}
  const latest = isObject(tests.latest) && str(tests.latest.commit) ? { pass: num(tests.latest.pass), cases: num(tests.latest.cases), commit: tests.latest.commit as string } : null
  const dec = isObject(s.decision) ? s.decision : null
  return {
    id,
    ...(r.ref ? { ref: r.ref } : {}),
    title: str(doc.title) ?? `Improve ${r.skill}?`,
    status: r.status,
    skill: r.skill,
    raisedAt: r.raisedAt,
    ...(str(doc.due_date) ? { due: (doc.due_date as string).slice(0, 10) } : {}),
    decision: r.decision ? { kind: r.decision, ...(str(dec?.reason) ? { reason: dec?.reason as string } : {}), ...(str(dec?.at) ? { at: dec?.at as string } : {}) } : null,
    triggers,
    evidence: {
      runs: num(ev.runs),
      failures: num(ev.failures),
      suites: num(tests.suites),
      latest,
      safeguards: Array.isArray(ev.safeguards) ? ev.safeguards.filter((x): x is string => typeof x === "string") : [],
      owner: str(ev.owner) ?? null,
    },
  }
}

// ── Slice 2: the Today line ──────────────────────────────────────────────────────────────────────────────────────────

/** "Dec 4", in Central time. */
const dayShort = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" }) : "an unknown day")

/**
 * The scout's one Today line (lib/agent/today.ts; Display Standard §3.14): the proposals open on To do, new (raised in
 * the last 24 hours) or waiting on his decision, and the approved ones waiting for their build-sequence line. Amber
 * while one waits on him. None when no Scout row is open: a pass that changes nothing adds nothing to the brief. Its
 * link opens the oldest undecided proposal's drawer.
 */
export function scoutTodayLine(rows: ScoutRowView[], now: string): TodayLine | null {
  const open = rows.filter(isOpenRow)
  if (!open.length) return null
  const byRaised = (a: ScoutRowView, b: ScoutRowView) => (a.raisedAt ?? "").localeCompare(b.raisedAt ?? "") || a.id.localeCompare(b.id)
  const waiting = open.filter((r) => !r.decision).sort(byRaised)
  const approved = open.filter((r) => r.decision === "approved").sort(byRaised)
  const at = Date.parse(now)
  const fresh = waiting.filter((r) => r.raisedAt && at - Date.parse(r.raisedAt) <= DAY_MS).length
  const skills = [...new Set(waiting.map((r) => r.skill))].join(", ")
  const parts: string[] = []
  if (waiting.length === 1) parts.push(fresh ? `1 new proposal: improve ${skills}` : `1 proposal waiting since ${dayShort(waiting[0].raisedAt)}: improve ${skills}`)
  else if (waiting.length > 1) parts.push(`${waiting.length} proposals waiting${fresh ? `, ${fresh} new` : ` since ${dayShort(waiting[0].raisedAt)}`}: improve ${skills}`)
  if (approved.length) parts.push(`${approved.length} approved, waiting for ${approved.length === 1 ? "its build-sequence line" : "their build-sequence lines"}`)
  const first = waiting[0] ?? approved[0]
  if (!first) return null
  return { key: "scout", tone: waiting.length ? "late" : "info", title: "Skill scout", detail: parts.join(" · "), href: `/admin/todo?scout=${encodeURIComponent(first.id)}`, linkLabel: "Open" }
}

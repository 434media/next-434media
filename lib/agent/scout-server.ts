/**
 * The skill scout's reads and its pass (lib/agent/scout.ts decides; 434 build sequence V1 item 5, slice 1). Called by
 * the daily `skill-scout` cron and by the Agents page. Reads only: the agent tasks and, for each failed one, its last
 * ledger entry; the drafts and their decisions; the exam reports; the pins; and the skill index on 434-context's main,
 * through the read-only GitHub App (lib/skills/catalog-view.ts). It writes nothing, in any mode.
 *
 * The switch: `skill-scout` in `crm_meta/agent_controls` (lib/agent/controls.ts), off at merge. `off` reads nothing;
 * `proof` plans and reports; `draft` does the same in this slice, because its writes come with slice 2 and Draft waits
 * for Polí's cut-over. A stop turns it off. The mode is read as Polí's is (lib/agent/poli-server.ts
 * `readRuleSkillMode`): Production reads the switch, a staging preview reads staging's, and anything else is off.
 */
import type { SkillMode } from "./controls"
import type { AgentTask, LedgerEntry } from "./ledger"
import type { StoredApproval } from "./review"
import type { StoredExamReport } from "./exam-reports"
import { readRuleSkillMode } from "./poli-server"
import { LOG_WINDOW_MS, SCOUT_SKILL, planScout, scoutLine, type ScoutInput, type ScoutPlan } from "./scout"

/** The most of each the pass reads; more is reported, never silently cut. */
export const SCOUT_READ_LIMITS = { tasks: 2000, approvals: 300, exams: 100 } as const

/** The scout's mode now. Never cached. */
export async function readScoutMode(env: Record<string, string | undefined> = process.env, readStored?: () => Promise<unknown>): Promise<SkillMode> {
  return readRuleSkillMode(SCOUT_SKILL, env, readStored)
}

export type ScoutRead = Omit<ScoutInput, "now"> & { truncated?: boolean }

export interface ScoutPassDeps {
  mode: () => Promise<SkillMode>
  read: () => Promise<ScoutRead>
  now: () => string
}

export interface ScoutPassResult {
  mode: SkillMode
  /** Off: nothing read. Proof: planned and reported. Draft: the same in this slice; nothing is written. */
  note: "off" | "proof" | "draft-not-built"
  plan?: ScoutPlan
  truncated?: boolean
}

/** One pass. Plans in proof and draft; writes nothing in any mode. */
export async function runScoutPass(deps: ScoutPassDeps): Promise<ScoutPassResult> {
  const mode = await deps.mode()
  if (mode === "off") return { mode, note: "off" }
  const { truncated, ...read } = await deps.read()
  const plan = planScout({ ...read, now: deps.now() })
  return { mode, note: mode === "proof" ? "proof" : "draft-not-built", plan, ...(truncated ? { truncated } : {}) }
}

/** The live reads. A read that fails throws: a pass without the skill index would mislabel every candidate. */
export async function readScoutInput(now = new Date().toISOString()): Promise<ScoutRead> {
  const [{ getDb }, { readSkillCatalog }, { CRM_COLLECTIONS }, { AGENT_LEDGER_COLLECTION, AGENT_TASKS_COLLECTION, ledgerEntryId }, { EXAM_REPORTS_COLLECTION }, { AGENT_SKILLS_COLLECTION }] = await Promise.all([
    import("../firebase-admin"),
    import("../skills/catalog-view"),
    import("../../types/crm-types"),
    import("./ledger"),
    import("./exam-reports"),
    import("./intake"),
  ])
  const since = new Date(Date.parse(now) - LOG_WINDOW_MS).toISOString()
  const d = getDb()
  const L = SCOUT_READ_LIMITS
  const [tasksSnap, approvalsSnap, examsSnap, pinsSnap, catalog] = await Promise.all([
    d.collection(AGENT_TASKS_COLLECTION).where("updatedAt", ">=", since).limit(L.tasks).get(),
    d.collection(CRM_COLLECTIONS.SEND_APPROVALS).orderBy("createdAt", "desc").limit(L.approvals).get(),
    d.collection(EXAM_REPORTS_COLLECTION).orderBy("startedAt", "desc").limit(L.exams).get(),
    d.collection(AGENT_SKILLS_COLLECTION).get(),
    readSkillCatalog(),
  ])
  const tasks = tasksSnap.docs.map((x) => x.data() as AgentTask)
  // A failure's code is its task's last ledger entry; only failed tasks need one.
  const lastRefs = tasks
    .filter((t) => (t.state === "failed" || t.state === "needs_reconciliation") && t.seq > 0)
    .map((t) => d.collection(AGENT_LEDGER_COLLECTION).doc(ledgerEntryId(t.id, t.seq)))
  const entries = lastRefs.length ? (await d.getAll(...lastRefs)).filter((x) => x.exists).map((x) => x.data() as LedgerEntry) : []
  const pins: Record<string, string | null> = Object.fromEntries(
    pinsSnap.docs.map((x) => {
      const commit = (x.data() as { commit?: unknown }).commit
      return [x.id, typeof commit === "string" ? commit : null]
    }),
  )
  return {
    skills: catalog.skills.map((s) => ({ name: s.name, owner: s.owner, examSuites: s.exam.suites })),
    tasks,
    entries,
    approvals: approvalsSnap.docs.map((x) => x.data() as StoredApproval),
    exams: examsSnap.docs.map((x) => x.data() as StoredExamReport),
    pins,
    truncated: tasksSnap.size >= L.tasks || approvalsSnap.size >= L.approvals || examsSnap.size >= L.exams,
  }
}

/** The live pass: the live switch, the live reads. */
export async function runScoutPassLive(): Promise<ScoutPassResult> {
  const now = new Date().toISOString()
  return runScoutPass({ mode: () => readScoutMode(), read: () => readScoutInput(now), now: () => now })
}

export function summarizeScout(r: ScoutPassResult): string {
  if (r.note === "off" || !r.plan) return "Skill scout off"
  return `Skill scout ${r.mode}: ${scoutLine(r.plan)} (nothing written)${r.truncated ? "; a read was cut at its limit" : ""}`
}

/** What the Agents page shows of a pass: counts, and per candidate its skill, triggers and what is missing. No words. */
export function scoutView(r: ScoutPassResult) {
  if (!r.plan) return { mode: r.mode, note: r.note, line: summarizeScout(r), candidates: [] }
  const row = (status: "propose" | "waiting" | "gathering" | "held") => (c: ScoutPlan["propose"][number]) => ({
    skill: c.skill,
    status,
    triggers: c.triggers.map((t) => ({ kind: t.kind, code: t.code, count: t.count, windowDays: t.windowDays })),
    missing: c.missing,
    runs: c.evidence.runs,
    owner: c.evidence.owner,
  })
  return {
    mode: r.mode,
    note: r.note,
    line: summarizeScout(r),
    at: r.plan.at,
    counts: { propose: r.plan.propose.length, waiting: r.plan.waiting.length, gathering: r.plan.gathering.length, held: r.plan.held.length },
    candidates: [...r.plan.propose.map(row("propose")), ...r.plan.waiting.map(row("waiting")), ...r.plan.gathering.map(row("gathering")), ...r.plan.held.map(row("held"))],
    truncated: r.truncated === true,
  }
}

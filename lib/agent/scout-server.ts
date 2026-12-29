/**
 * The skill scout's reads, its pass and its two writes (lib/agent/scout.ts decides; 434 build sequence V1 item 5,
 * slices 1 and 2). Called by the daily `skill-scout` cron, the Agents page and the Scout drawer.
 *
 * Reads: the agent tasks and, for each failed one, its last ledger entry; the drafts and their decisions; the exam
 * reports; the pins; the Scout rows on To do (`crm_tasks` by `source`); and the skill index on 434-context's main,
 * through the read-only GitHub App (lib/skills/catalog-view.ts).
 *
 * Writes, each one transaction through the ledger (lib/agent/ledger-server.ts `AgentDb.run`), as Polí's are:
 *  - `writeProposal` (the daily pass, in draft only): the proposal's ledger task, three entries (`task_created`,
 *    `run_started`, `routed`) and the founder's Scout row, under one fixed id, created, so a second pass writes nothing;
 *  - `decideProposal` (the founder, in the Scout drawer): his decision on the row and a ledger task for it
 *    (`task_created`, `run_started`, `edit_applied` with the decision's code).
 * Nothing else is written, by anything here. The scout never writes to a security layer: no switch, rule, version or
 * permission.
 *
 * The switch: `skill-scout` in `crm_meta/agent_controls` (lib/agent/controls.ts). `off` reads nothing; `proof` plans and
 * reports; `draft` writes the proposals, and waits for Polí's cut-over: until then the switch route refuses it. A stop
 * turns it off. The mode is read as Polí's is (lib/agent/poli-server.ts `readRuleSkillMode`): Production reads the
 * switch, a staging preview reads staging's, and anything else is off.
 */
import type { SkillMode } from "./controls"
import { advance, buildEntry, newTask, type AgentTask, type LedgerEntry } from "./ledger"
import type { AgentDb } from "./ledger-server"
import type { StoredApproval } from "./review"
import type { StoredExamReport } from "./exam-reports"
import type { TodayLine } from "./today"
import { SCOUT_SOURCE } from "./poli"
import { CRM_TASKS, readOpenDocs, readRuleSkillMode } from "./poli-server"
import {
  LOG_WINDOW_MS, SCOUT_ACTOR, SCOUT_DECISION_OBJECTIVE, SCOUT_OBJECTIVE, SCOUT_SKILL, ScoutRefused, citedApprovals, decisionCode, decisionPatch, isOpenRow,
  isProposalId, planScout, scoutDrawerView, scoutLine, scoutRowRefusal, scoutRowView, scoutTaskRecord, scoutTodayLine,
  type ScoutCandidate, type ScoutDecision, type ScoutDrawer, type ScoutInput, type ScoutPlan, type ScoutRowView,
} from "./scout"

/** The most of each the pass reads; more is reported, never silently cut. */
export const SCOUT_READ_LIMITS = { tasks: 2000, approvals: 300, exams: 100, rows: 500 } as const

/** The scout's mode now. Never cached. */
export async function readScoutMode(env: Record<string, string | undefined> = process.env, readStored?: () => Promise<unknown>): Promise<SkillMode> {
  return readRuleSkillMode(SCOUT_SKILL, env, readStored)
}

export type ScoutRead = Omit<ScoutInput, "now"> & { truncated?: boolean }

export interface ScoutPassDeps {
  mode: () => Promise<SkillMode>
  read: () => Promise<ScoutRead>
  now: () => string
  /** The store the proposals are written to, in draft. */
  db?: AgentDb
  /** The founder's roster name (lib/agent/poli-server.ts readFounderAssignee); null writes nothing. */
  founder?: () => Promise<string | null>
  /** Gives a proposal its TSK reference after it commits (lib/record-refs.ts). Best effort. */
  numberTask?: (id: string) => Promise<void>
  /** False: plan and report, never write, whatever the mode (the Agents page's read). */
  write?: boolean
}

export interface ScoutPassResult {
  mode: SkillMode
  /**
   * Off: nothing read. Proof: planned and reported, nothing written. Draft: the proposals written. Founder-unresolved:
   * draft, but the founder is not on the roster, so nothing was written. Read-only: draft, read without writing.
   */
  note: "off" | "proof" | "draft" | "founder-unresolved" | "read-only"
  plan?: ScoutPlan
  /** The proposals this pass wrote, by id. */
  proposed: string[]
  /** Proposals not written: already there, or their write failed (logged). */
  skipped: number
  /** The Scout rows open on To do, as read for this pass. */
  open?: ScoutRowView[]
  truncated?: boolean
}

/**
 * One pass. Plans in proof and draft; writes only in draft, one transaction per proposal, and a proposal that fails
 * is left for the next pass and does not stop the rest.
 */
export async function runScoutPass(deps: ScoutPassDeps): Promise<ScoutPassResult> {
  const mode = await deps.mode()
  if (mode === "off") return { mode, note: "off", proposed: [], skipped: 0 }
  const { truncated, ...read } = await deps.read()
  const now = deps.now()
  const plan = planScout({ ...read, now })
  const base = { mode, plan, proposed: [] as string[], skipped: 0, open: (read.rows ?? []).filter(isOpenRow), ...(truncated ? { truncated } : {}) }
  if (mode === "proof") return { ...base, note: "proof" }
  if (deps.write === false) return { ...base, note: "read-only" }
  if (!deps.db || !deps.founder) throw new Error("The skill scout's draft needs its store and the founder")
  const founder = await deps.founder()
  if (!founder) return { ...base, note: "founder-unresolved" }
  for (const c of plan.propose) {
    try {
      const out = await writeProposal(deps.db, c, founder, now)
      if (out !== "written" || !c.id) {
        base.skipped++
        continue
      }
      base.proposed.push(c.id)
      const id = c.id
      await deps.numberTask?.(id).catch((e: unknown) => console.error(`[skill-scout] ${id} has no TSK reference yet:`, e instanceof Error ? e.message : e))
    } catch (e) {
      console.error(`[skill-scout] the proposal for ${c.skill} was not written:`, e instanceof Error ? e.message : e)
      base.skipped++
    }
  }
  return { ...base, note: "draft" }
}

/**
 * One proposal: its ledger task, three entries and the founder's Scout row, committed together under the proposal's
 * fixed id. Both are checked first and the row is created, so a second pass, or two racing, write nothing new.
 */
export async function writeProposal(db: AgentDb, c: ScoutCandidate, founder: string, at: string): Promise<"written" | "exists"> {
  const id = c.id
  if (!id) throw new Error(`the proposal for ${c.skill} has no id`)
  const record = scoutTaskRecord(c, founder, at)
  return db.run(async (tx): Promise<"written" | "exists"> => {
    if (await tx.getTask(id)) return "exists"
    if (await tx.getDoc(CRM_TASKS, id)) return "exists"
    const event = `skill:${c.skill}`
    let task: AgentTask = newTask({ id, property: "434", objective: SCOUT_OBJECTIVE, workflow: `${SCOUT_SKILL}/improve`, budgetUsd: 0, lineage: { event }, requestedBy: SCOUT_ACTOR, now: at })
    const e1 = buildEntry(task, { kind: "task_created", actor: SCOUT_ACTOR, refs: { event } }, at)
    task = advance(task, e1)
    const e2 = buildEntry(task, { kind: "run_started", actor: SCOUT_ACTOR }, at)
    task = advance(task, e2, "running")
    const e3 = buildEntry(task, { kind: "routed", actor: SCOUT_ACTOR, refs: { event, record: `${CRM_TASKS}:${id}` }, reasonCode: "improve" }, at)
    task = advance(task, e3, "done")
    tx.createDoc(CRM_TASKS, id, record)
    tx.appendEntry(e1)
    tx.appendEntry(e2)
    tx.appendEntry(e3)
    tx.putTask(task)
    return "written"
  })
}

/**
 * His decision on a proposal, from the Scout drawer: the row's change (lib/agent/scout.ts decisionPatch) and a ledger
 * task for it, in one transaction. The row is read again inside it, so a row closed or decided since is refused, and
 * every comment on it stays. Throws ScoutRefused: 404 for a row that is not a true Scout row, 409 for one that is
 * closed or already decided.
 */
export async function decideProposal(db: AgentDb, id: string, d: ScoutDecision, who: { name: string; email: string }, now: string): Promise<{ status: string; decision: "approved" | "not-now" }> {
  if (!isProposalId(id)) throw new ScoutRefused("No skill scout proposal has that id", 404)
  const did = `scout-decision-${id}`
  return db.run(async (tx) => {
    const doc = await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id)
    const refusal = scoutRowRefusal(id, doc)
    if (refusal) throw refusal
    if (await tx.getTask(did)) throw new ScoutRefused("This proposal is already decided", 409)
    const record = `${CRM_TASKS}:${id}`
    let task: AgentTask = newTask({ id: did, property: "434", objective: SCOUT_DECISION_OBJECTIVE, workflow: `${SCOUT_SKILL}/decide`, budgetUsd: 0, lineage: { event: record }, requestedBy: "founder", now })
    const e1 = buildEntry(task, { kind: "task_created", actor: "founder", refs: { event: record } }, now)
    task = advance(task, e1)
    const e2 = buildEntry(task, { kind: "run_started", actor: "founder" }, now)
    task = advance(task, e2, "running")
    const e3 = buildEntry(task, { kind: "edit_applied", actor: "founder", refs: { record }, reasonCode: decisionCode(d) }, now)
    task = advance(task, e3, "done")
    const patch = decisionPatch(doc as Record<string, unknown>, d, who, now)
    tx.mergeDoc(CRM_TASKS, id, patch, { touchUpdatedAt: true })
    tx.appendEntry(e1)
    tx.appendEntry(e2)
    tx.appendEntry(e3)
    tx.putTask(task)
    return { status: String(patch.status), decision: d.decision === "approve" ? ("approved" as const) : ("not-now" as const) }
  })
}

/** The Scout rows on To do, open and closed: one equality read on `source`, so no index is needed. */
export async function readScoutRows(): Promise<{ rows: ScoutRowView[]; truncated: boolean }> {
  const { getDb } = await import("../firebase-admin")
  const snap = await getDb().collection(CRM_TASKS).where("source", "==", SCOUT_SOURCE).limit(SCOUT_READ_LIMITS.rows).get()
  const rows = snap.docs.map((x) => scoutRowView(x.id, x.data() as Record<string, unknown>)).filter((r): r is ScoutRowView => r !== null)
  return { rows, truncated: snap.size >= SCOUT_READ_LIMITS.rows }
}

/** The open Scout rows, picked from every open row, so the closed ones take no room (TSK-188). */
async function readOpenScoutRows(): Promise<ScoutRowView[]> {
  return (await readOpenDocs()).docs.map((d) => scoutRowView(d.id, d.data)).filter((r): r is ScoutRowView => r !== null)
}

/**
 * The scout's Today line, read when To do opens. Only in Draft, the one mode that writes rows: in Proof and Off the
 * Agents page row is the scout's one surface, so they read no rows here. None with no open row, and none when it cannot
 * be read: Today never fails for it.
 */
export async function readScoutToday(now: string, deps: { mode?: () => Promise<SkillMode>; rows?: () => Promise<ScoutRowView[]> } = {}): Promise<TodayLine | null> {
  try {
    if ((await (deps.mode ?? (() => readScoutMode()))()) !== "draft") return null
    return scoutTodayLine(await (deps.rows ?? readOpenScoutRows)(), now)
  } catch (e) {
    console.error("[skill-scout] Today's line could not be read:", e instanceof Error ? e.message : e)
    return null
  }
}

/**
 * The Scout drawer's read: the row and the decided drafts it cites (`send_approvals`, by id), nothing else. It never
 * reads the skill index, so it needs no GitHub App. Throws ScoutRefused (404) for anything but a true Scout row.
 */
export async function readProposal(id: string): Promise<ScoutDrawer> {
  if (!isProposalId(id)) throw new ScoutRefused("No skill scout proposal has that id", 404)
  const [{ getDb }, { CRM_COLLECTIONS }] = await Promise.all([import("../firebase-admin"), import("../../types/crm-types")])
  const d = getDb()
  const snap = await d.collection(CRM_TASKS).doc(id).get()
  const doc = snap.exists ? (snap.data() as Record<string, unknown>) : null
  if (!doc || !scoutRowView(id, doc)) throw new ScoutRefused("No skill scout proposal has that id", 404)
  const ids = citedApprovals(doc)
  const found = ids.length ? await d.getAll(...ids.map((a) => d.collection(CRM_COLLECTIONS.SEND_APPROVALS).doc(a))) : []
  const approvals = found.filter((x) => x.exists).map((x) => ({ ...(x.data() as StoredApproval), id: x.id }))
  return scoutDrawerView(id, doc, approvals)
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
  const [tasksSnap, approvalsSnap, examsSnap, pinsSnap, catalog, scoutRows] = await Promise.all([
    d.collection(AGENT_TASKS_COLLECTION).where("updatedAt", ">=", since).limit(L.tasks).get(),
    d.collection(CRM_COLLECTIONS.SEND_APPROVALS).orderBy("createdAt", "desc").limit(L.approvals).get(),
    d.collection(EXAM_REPORTS_COLLECTION).orderBy("startedAt", "desc").limit(L.exams).get(),
    d.collection(AGENT_SKILLS_COLLECTION).get(),
    readSkillCatalog(),
    readScoutRows(),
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
    rows: scoutRows.rows,
    truncated: tasksSnap.size >= L.tasks || approvalsSnap.size >= L.approvals || examsSnap.size >= L.exams || scoutRows.truncated,
  }
}

/**
 * The live pass: the live switch, the live reads, the default store, the founder from the roster. `write: false` (the
 * Agents page) plans and reports in every mode and writes nothing: only the daily cron writes proposals.
 */
export async function runScoutPassLive(opts: { write?: boolean } = {}): Promise<ScoutPassResult> {
  const now = new Date().toISOString()
  const [{ firestoreAgentDb }, { readFounderAssignee }] = await Promise.all([import("./ledger-server"), import("./poli-server")])
  return runScoutPass({
    mode: () => readScoutMode(),
    read: () => readScoutInput(now),
    now: () => now,
    db: firestoreAgentDb(),
    founder: readFounderAssignee,
    write: opts.write,
    numberTask: async (id) => {
      const [{ getDb, admin }, { assignRefIfMissing, firestoreRefStore }] = await Promise.all([import("../firebase-admin"), import("../record-refs")])
      await assignRefIfMissing(firestoreRefStore(getDb()), CRM_TASKS, id, "TSK", { now: admin.firestore.FieldValue.serverTimestamp() })
    },
  })
}

export function summarizeScout(r: ScoutPassResult): string {
  if (r.note === "off" || !r.plan) return "Skill scout off"
  const wrote =
    r.note === "draft"
      ? `; proposed ${r.proposed.length}${r.skipped ? `, ${r.skipped} not written` : ""}`
      : r.note === "founder-unresolved"
        ? "; the founder is not on the roster, nothing written"
        : " (nothing written)"
  return `Skill scout ${r.mode}: ${scoutLine(r.plan)}${wrote}${r.truncated ? "; a read was cut at its limit" : ""}`
}

/**
 * What the Agents page shows of a pass: counts, per candidate its skill, triggers and what is missing, and the Scout
 * rows open on To do (ids and codes, for the Proposed rule link). No words.
 */
export function scoutView(r: ScoutPassResult) {
  const open = (r.open ?? []).map((o) => ({ id: o.id, ...(o.ref ? { ref: o.ref } : {}), skill: o.skill, codes: o.codes, decision: o.decision ?? null }))
  if (!r.plan) return { mode: r.mode, note: r.note, line: summarizeScout(r), candidates: [], open }
  const row = (status: "propose" | "waiting" | "gathering" | "held" | "open" | "recent") => (c: ScoutPlan["propose"][number]) => ({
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
    counts: { propose: r.plan.propose.length, waiting: r.plan.waiting.length, gathering: r.plan.gathering.length, held: r.plan.held.length, open: r.plan.open.length, recent: r.plan.recent.length },
    candidates: [
      ...r.plan.propose.map(row("propose")),
      ...r.plan.waiting.map(row("waiting")),
      ...r.plan.open.map(row("open")),
      ...r.plan.recent.map(row("recent")),
      ...r.plan.gathering.map(row("gathering")),
      ...r.plan.held.map(row("held")),
    ],
    proposed: r.proposed,
    open,
    truncated: r.truncated === true,
  }
}

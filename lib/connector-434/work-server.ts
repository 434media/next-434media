/**
 * The 434 connector's working tools, the reads and writes (lib/connector-434/work.ts decides; Polí slice 2).
 *
 * Each write is one transaction (lib/agent/ledger-server.ts `AgentDb.run`): the CRM write, its ledger task and the
 * task's entries commit together, or nothing does.
 *  - create_task: `task_created`, `run_started`, `edit_applied` (refs.record = the CRM task, reason `task-created`),
 *    then `done`. The task's short reference is taken from its counter in the same transaction.
 *  - save_draft: `task_created`, `run_started`, `draft_queued` (refs.record = the CRM task, hashes.draft), then `done`.
 * No new ledger kind or collection.
 *
 * Server only. `WorkDeps` is injectable so the tests run on the in-memory store.
 */
import { advance, buildEntry, newTask, type AgentTask } from "../agent/ledger"
import type { AgentDb } from "../agent/ledger-server"
import { REF_COUNTER_COLLECTION, formatRef, nextNumberFrom, refCounterDocId } from "../record-refs"
import {
  CREATE_OBJECTIVE, DRAFT_OBJECTIVE, WORK_SKILL, WRITES_PER_HOUR, WorkRefused, checkCreate, checkDraft, connectorTaskRecord, draftRefusal,
  openTaskRows, replyDraftRecord, workAllowed, writesInLastHour, type CreateTaskInput, type OpenTaskRow, type SaveDraftInput,
} from "./work"

export const CRM_TASKS = "crm_tasks"

/** Who is calling, as the writes record them. */
export interface WorkCaller {
  /** The ledger actor: "founder" or "member:<roster id>". */
  actor: string
  /** Their name as tasks are assigned (`assigned_to`, the roster record's name). */
  assignee: string
}

export interface WorkDeps {
  db: AgentDb
  now: () => string
  newId: () => string
  /** The kill switch now (lib/agent/controls.ts readAgentControls). */
  controls: () => Promise<{ stopped: boolean; skills: Record<string, string> }>
  /** Ledger tasks created since a time (any requester; filtered here). */
  recentTasks: (sinceIso: string) => Promise<{ requestedBy?: unknown; objective?: unknown; createdAt?: unknown }[]>
  /** CRM tasks with one field equal to a value, at most `limit`. */
  tasksWhere: (field: string, value: string, limit: number) => Promise<{ id: string; data: Record<string, unknown> }[]>
}

async function gate(deps: WorkDeps, caller: WorkCaller): Promise<string> {
  const off = workAllowed(await deps.controls())
  if (off) throw off
  const now = deps.now()
  const since = new Date(Date.parse(now) - 60 * 60 * 1000).toISOString()
  if (writesInLastHour(await deps.recentTasks(since), caller.actor, now) >= WRITES_PER_HOUR) {
    throw new WorkRefused(`You have made ${WRITES_PER_HOUR} writes in the last hour, the limit. Try again later.`, "rate-limited")
  }
  return now
}

/** The ledger task for one connector write, moved through its entries to `done`. */
function ledgerTask(id: string, objective: string, step: string, record: string, caller: WorkCaller, at: string, final: Parameters<typeof buildEntry>[1]) {
  let task: AgentTask = newTask({ id, property: "434", objective, workflow: `${WORK_SKILL}/${step}`, budgetUsd: 0, lineage: { event: record }, requestedBy: caller.actor, now: at })
  const e1 = buildEntry(task, { kind: "task_created", actor: caller.actor, refs: { event: record } }, at)
  task = advance(task, e1)
  const e2 = buildEntry(task, { kind: "run_started", actor: caller.actor }, at)
  task = advance(task, e2, "running")
  const e3 = buildEntry(task, final, at)
  task = advance(task, e3, "done")
  return { task, entries: [e1, e2, e3] }
}

/** my_open_tasks: the caller's own open tasks. */
export async function listMyOpenTasks(deps: WorkDeps, caller: WorkCaller, ref?: string): Promise<OpenTaskRow[]> {
  return openTaskRows(await deps.tasksWhere("assigned_to", caller.assignee, 500), caller.assignee, ref)
}

/** create_task: one task assigned to the caller. Returns its reference and id. */
export async function createConnectorTask(deps: WorkDeps, caller: WorkCaller, input: CreateTaskInput): Promise<{ ref: string; id: string }> {
  const c = checkCreate(input, caller.actor)
  const now = await gate(deps, caller)
  if (c.sourceKeyHash) {
    const open = (await deps.tasksWhere("connector.source_key", c.sourceKeyHash, 20)).filter(({ data }) => data.status !== "completed" && data.status !== "deferred")
    if (open.length) {
      const ref = typeof open[0].data.ref === "string" ? open[0].data.ref : open[0].id
      throw new WorkRefused(`An open task already covers this item: ${ref}. Nothing was written.`, "duplicate")
    }
  }
  const id = deps.newId()
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    const counter = await tx.getDoc(REF_COUNTER_COLLECTION, refCounterDocId("TSK"))
    const n = nextNumberFrom(counter)
    const ref = formatRef("TSK", n)
    const { task, entries } = ledgerTask(`connector-${id}`, CREATE_OBJECTIVE, "create-task", record, caller, now, { kind: "edit_applied", actor: caller.actor, refs: { record }, reasonCode: "task-created" })
    tx.createDoc(CRM_TASKS, id, connectorTaskRecord(c, caller, ref, now))
    tx.mergeDoc(REF_COUNTER_COLLECTION, refCounterDocId("TSK"), { next: n + 1, updated_at: now })
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ref, id }
  })
}

/** save_draft: a reply draft on one of the caller's own open tasks. Returns the task's reference and the draft's hash. */
export async function saveConnectorDraft(deps: WorkDeps, caller: WorkCaller, input: SaveDraftInput): Promise<{ ref: string; saved: true; hash: string }> {
  const d = checkDraft(input)
  const now = await gate(deps, caller)
  const found = await deps.tasksWhere("ref", d.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${d.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const refused = draftRefusal(found[0]?.data ?? null, caller.assignee)
  if (refused) throw refused
  const id = found[0].id
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Read again inside the transaction: the task may have been closed or reassigned since.
    const current = await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id)
    const again = draftRefusal(current, caller.assignee)
    if (again) throw again
    const draft = replyDraftRecord(d, caller.actor, current?.reply_draft, now)
    const { task, entries } = ledgerTask(`connector-draft-${id}-${draft.hash.slice(0, 12)}-${Date.parse(now)}`, DRAFT_OBJECTIVE, "save-draft", record, caller, now, { kind: "draft_queued", actor: caller.actor, refs: { record }, hashes: { draft: draft.hash } })
    tx.mergeDoc(CRM_TASKS, id, { reply_draft: draft }, { touchUpdatedAt: true })
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ref: d.ref, saved: true as const, hash: draft.hash }
  })
}

/** The live store and switch. */
export async function liveWorkDeps(): Promise<WorkDeps> {
  const [{ getDb }, { firestoreAgentDb }, { readAgentControls }, { AGENT_TASKS_COLLECTION }] = await Promise.all([
    import("../firebase-admin"), import("../agent/ledger-server"), import("../agent/controls"), import("../agent/ledger"),
  ])
  const db = getDb()
  return {
    db: firestoreAgentDb(),
    now: () => new Date().toISOString(),
    newId: () => db.collection(CRM_TASKS).doc().id,
    controls: () => readAgentControls(),
    recentTasks: async (since) => (await db.collection(AGENT_TASKS_COLLECTION).where("createdAt", ">=", since).limit(1000).get()).docs.map((x) => x.data()),
    tasksWhere: async (field, value, limit) => (await db.collection(CRM_TASKS).where(field, "==", value).limit(limit).get()).docs.map((x) => ({ id: x.id, data: x.data() })),
  }
}

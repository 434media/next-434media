/**
 * Task edits with their records, each committed with its ledger entry in one transaction (lib/agent/ledger-server.ts):
 *  - the Ask panel's task edit (due date, status, assignee): the task's new fields, a `record_edit` Activity holding each
 *    field before and after (triaged at once, so it never reaches the inbox), and an `edit_applied` entry on the turn's
 *    task;
 *  - the 434 connector's task edits (lib/connector-434/work-server.ts update_task and hand_task_to_teammate; To do
 *    hand-off fix, the founder's "Approve", 2026-12-14): decided here by the same `planTaskEdit` (the patch checked
 *    against the caller's field list, who may make it, each field before and after) and committed there, on the edit's
 *    own ledger task, with the same Activity;
 *  - its undo, within UNDO_WINDOW_MS, by the person who made it or the founder: the fields back, a second `record_edit`
 *    Activity under a fixed id (so an edit is undone once only), and an `edit_undone` entry. A field changed again
 *    since the edit is not overwritten: the undo is refused instead. Ask's Undo takes only Ask's edit ids, the
 *    connector's only the connector's (review M5);
 *  - a triage's ledger entry: the triage itself goes through the existing service (lib/core-model/service.ts
 *    triageActivity and undoTriage), and this records it.
 *
 * Neither an edit nor an undo closes an open security-check row (TSK-115; founder, 2026-12-15): Ask is an agent path, and
 * only the daily security check, once the fix is confirmed, or the founder in the admin's task drawer closes that row
 * (lib/agent/poli.ts SECURITY_ROW_CLOSERS). Both refuse inside the transaction, on the row as read there.
 *
 * The ledger holds ids and hashes only (lib/agent/ledger.ts). Who made the edit is on the Activity (`created_by`).
 * Pure apart from the injected AgentDb.
 */
import { CRM_COLLECTIONS } from "../../types/crm-types"
import { TASK_OWNER_FIELDS, changesAny, ownsRecord } from "../admin-roles"
import { LedgerRefused } from "../agent/ledger"
import { SECURITY_CLOSE_REFUSAL, SECURITY_ROW_CLOSERS, closesSecurityRow } from "../agent/poli"
import { step, type AgentDb } from "../agent/ledger-server"
import { canonicalJson, contentHash } from "../send-approval"
import { normalizeNextOwner, type NextOwner } from "../next-owner"
import { createdHisRow, maySeeTask, type TaskViewer } from "../founder-rows"
import { UNDO_WINDOW_MS } from "./policy"
import { isRealDay, savedTaskProblem } from "../task-rule"

export const TASKS_COLLECTION = "crm_tasks"
export const TASK_STATUSES = ["not_started", "in_progress", "completed", "blocked"] as const
export type TaskStatusValue = (typeof TASK_STATUSES)[number]

/**
 * A task edit's fields, as stored. Ask changes the first three; the connector its own list (lib/connector-434/work.ts
 * CONNECTOR_TASK_FIELDS). A null removes the field.
 */
export interface TaskPatch {
  due_date?: string
  status?: TaskStatusValue
  assigned_to?: string
  priority?: string
  title?: string
  description?: string
  web_links?: string[]
  brand?: string
  opportunity_id?: string | null
  client_id?: string | null
  client_name?: string | null
  /** A checked, stamped value (lib/next-owner.ts), or null: the owner acts next. */
  next_owner?: NextOwner | null
}

/** The fields the Ask panel changes, as before the connector's edits. */
export const ASK_TASK_FIELDS: readonly string[] = ["due_date", "status", "assigned_to"]

export class AskRefused extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) {
    super(message)
    this.name = "AskRefused"
  }
}

export type Change = { field: string; before: unknown; after: unknown; winner: "crm" }
const PRIORITIES = ["low", "medium", "high", "urgent"]
// Canonical, so a stored map whose keys come back in another order (a next_owner) is still the same value.
const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null)

/**
 * The patch, checked: only the fields in `fields` (Ask's three by default), each well-formed. Any other field is refused
 * by name. The connector checks its own rules first (lib/connector-434/work.ts checkUpdate); this is the shape.
 */
export function checkTaskPatch(patch: TaskPatch, fields: readonly string[] = ASK_TASK_FIELDS): TaskPatch {
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v !== undefined && !fields.includes(k)) throw new AskRefused(`${k} cannot be changed here.`)
  }
  // The To do rule (lib/task-rule.ts): no deferral, and neither the date, the owner nor the status is ever emptied.
  const broken = savedTaskProblem(patch)
  if (broken) throw new AskRefused(broken)
  const out: TaskPatch = {}
  if (patch.due_date !== undefined) {
    if (!isRealDay(patch.due_date)) throw new AskRefused("A due date is YYYY-MM-DD.")
    out.due_date = patch.due_date
  }
  if (patch.status !== undefined) {
    if (!(TASK_STATUSES as readonly string[]).includes(patch.status)) throw new AskRefused(`Not a task status: ${patch.status}`)
    out.status = patch.status
  }
  if (patch.assigned_to !== undefined) {
    const a = patch.assigned_to.trim()
    if (!a || a.length > 100) throw new AskRefused("An assignee is a team member's name.")
    out.assigned_to = a
  }
  if (patch.priority !== undefined) {
    if (!PRIORITIES.includes(patch.priority)) throw new AskRefused(`A priority is one of ${PRIORITIES.join(", ")}.`)
    out.priority = patch.priority
  }
  if (patch.title !== undefined) {
    const t = typeof patch.title === "string" ? patch.title.trim() : ""
    if (!t || t.length > 140 || /[\r\n]/.test(t)) throw new AskRefused("A title is one line of at most 140 characters.")
    out.title = t
  }
  if (patch.description !== undefined) {
    if (typeof patch.description !== "string" || patch.description.length > 4000) throw new AskRefused("A description is text of at most 4,000 characters.")
    out.description = patch.description
  }
  if (patch.web_links !== undefined) {
    const links = patch.web_links
    if (!Array.isArray(links) || links.length > 10 || !links.every((l) => typeof l === "string" && l.length > 0 && l.length <= 500)) throw new AskRefused("Links are at most 10, each at most 500 characters.")
    out.web_links = [...links]
  }
  if (patch.brand !== undefined) {
    if (typeof patch.brand !== "string" || !patch.brand.trim()) throw new AskRefused("A brand is a name.")
    out.brand = patch.brand
  }
  for (const k of ["opportunity_id", "client_id", "client_name"] as const) {
    const v = patch[k]
    if (v === undefined) continue
    if (v !== null && (typeof v !== "string" || !v.trim() || v.length > 200)) throw new AskRefused(`${k} is a value, or null to remove it.`)
    out[k] = v
  }
  if (patch.next_owner !== undefined) {
    if (patch.next_owner !== null && !normalizeNextOwner(patch.next_owner)) throw new AskRefused("next_owner is a checked value, or null for the owner.")
    out.next_owner = patch.next_owner
  }
  if (!Object.keys(out).length) throw new AskRefused(fields === ASK_TASK_FIELDS ? "Nothing to change: a due date, a status or an assignee." : "Nothing to change.")
  return out
}

/** The fields a patch writes, as the task route's status shortcuts write them (completing stamps a completed date). */
export function taskWrite(current: Record<string, unknown>, patch: TaskPatch, nowIso: string): Record<string, unknown> {
  const write: Record<string, unknown> = { ...patch }
  if (patch.status === "completed" && current.status !== "completed") write.completed_date = nowIso
  if (patch.status && patch.status !== "completed" && current.status === "completed") write.completed_date = ""
  return write
}

/** A turn's task id is `ask-<uuid>`; its edits' Activities are `<turn>-e<n>`. A connector edit's is its own task's `-e1`. */
export const editActivityId = (turnTaskId: string, n: number) => `${turnTaskId}-e${n}`
const EDIT_ID = /^(ask-[A-Za-z0-9-]{1,80})-e\d{1,3}$/
export const undoActivityId = (editActivityId: string) => `${editActivityId}-undo`

/**
 * A connector edit's own ledger task: `connector-edit-<task>-<ms>` (update_task) or `connector-hand-<task>-<ms>` (a
 * hand-off). Its Activity is that id with `-e1`. Never an Ask id, so neither Undo takes the other's.
 */
export const connectorEditTaskId = (taskId: string, kind: "edit" | "hand", ms: number) => `connector-${kind}-${taskId}-${ms}`
const CONNECTOR_EDIT_ID = /^(connector-(?:edit|hand)-[A-Za-z0-9_.~-]{1,160})-e1$/
export const isConnectorEditId = (id: string) => CONNECTOR_EDIT_ID.test(id)

export interface TaskEditRules {
  /** The fields this caller may change; any other in the patch is refused by name. */
  fields: readonly string[]
  now: string
  /** Whether this caller may make this change to this task, as read in the same transaction. */
  mayEdit: (current: Record<string, unknown>, patch: TaskPatch) => boolean
  /** What a refusal by `mayEdit` says. */
  notAllowed: string
}

export interface TaskEditPlan {
  /** Every field the patch writes, changed or not (Ask's commit writes them all, as before). */
  write: Record<string, unknown>
  /** The fields that change, each before and after. */
  changes: Change[]
  title: string
}

/**
 * A task edit decided, writing nothing: the patch checked against the caller's fields, who may make it, and each field
 * before and after. Throws AskRefused. Ask's commit and the connector's both start here. An edit that would complete an
 * open security-check row is refused for everyone (TSK-115).
 */
export function planTaskEdit(taskId: string, current: Record<string, unknown> | null, patch: TaskPatch, rules: TaskEditRules): TaskEditPlan {
  const checked = checkTaskPatch(patch, rules.fields)
  if (!current) throw new AskRefused("That task was not found.", 404)
  if (closesSecurityRow(current, checked.status)) throw new AskRefused(SECURITY_CLOSE_REFUSAL, 403)
  if (!rules.mayEdit(current, checked)) throw new AskRefused(rules.notAllowed, 403)
  const write = taskWrite(current, checked, rules.now)
  const changes: Change[] = Object.entries(write)
    .filter(([k, v]) => !same(current[k], v))
    .map(([field, after]) => ({ field, before: current[field] ?? null, after, winner: "crm" as const }))
  if (!changes.length) throw new AskRefused("The task already has those values.", 409)
  return { write, changes, title: typeof current.title === "string" ? current.title : taskId }
}

/**
 * An edit record's visibility: `private` when a value it holds names a private Person (lib/next-owner.ts
 * `person_private`), so only the founder reads who; otherwise `business`, as every edit record was.
 */
export function editVisibility(changes: Change[]): "business" | "private" {
  const isPrivate = (v: unknown) => !!v && typeof v === "object" && (v as { person_private?: unknown }).person_private === true
  return changes.some((c) => c.field === "next_owner" && (isPrivate(c.before) || isPrivate(c.after))) ? "private" : "business"
}

export interface TaskEditInput {
  db: AgentDb
  turnTaskId: string
  /** The edit's number within the turn, for its Activity's id. */
  n: number
  taskId: string
  patch: TaskPatch
  /** Who made it: their address, as the CRM's other edits record it (`created_by`). */
  by: string
  /** Their display name: tasks name their owners by it (ownsRecord). */
  byName?: string
  /**
   * A full admin or super admin may reassign any task. Anyone else may reassign only a task they own (assigned,
   * secondary assignee or creator), the tasks route's rule (ADM-5 / F7; review 2026-12-09, M8). Absent: not a full admin.
   */
  fullAdmin?: boolean
  /** The ledger's actor ("founder" or "member:<id>"). */
  actor: string
  /** Who is editing, for whether they may see the task: a founder's row is not there for anyone else (TSK-113). */
  viewer: TaskViewer
  now: string
}

export interface AppliedEdit {
  activityId: string
  taskId: string
  title: string
  changes: Change[]
}

/** Applies a task edit, its `record_edit` Activity and its ledger entry together. */
export async function applyTaskEdit(i: TaskEditInput): Promise<AppliedEdit> {
  const patch = checkTaskPatch(i.patch)
  const activityId = editActivityId(i.turnTaskId, i.n)
  let applied: AppliedEdit | null = null
  await step(i.db, {
    taskId: i.turnTaskId,
    at: i.now,
    read: async (tx) => tx.getDoc<Record<string, unknown>>(TASKS_COLLECTION, i.taskId),
    decide: (_task, current) => {
      // A founder's row reads as not found to anyone but its creator and his named next owner, as planTaskEdit says it.
      if (current && !maySeeTask(current, i.viewer)) throw new AskRefused("That task was not found.", 404)
      const { write, changes, title } = planTaskEdit(i.taskId, current, patch, {
        fields: ASK_TASK_FIELDS,
        now: i.now,
        // A row of the founder's that this person created stays theirs to reassign (founder, 2026-12-15).
        mayEdit: (cur, p) => !changesAny(cur, p as Record<string, unknown>, TASK_OWNER_FIELDS) || i.fullAdmin === true ||
          ownsRecord({ email: i.by, name: i.byName }, cur.assigned_to, cur.secondary_assigned_to, cur.created_by) || createdHisRow(cur, i.viewer),
        notAllowed: "You can reassign only your own tasks.",
      })
      applied = { activityId, taskId: i.taskId, title, changes }
      return {
        fields: { kind: "edit_applied", actor: i.actor, refs: { activity: activityId, record: i.taskId }, hashes: { input: contentHash(changes) }, reasonCode: "task-edit" },
        write: (tx) => {
          tx.mergeDoc(TASKS_COLLECTION, i.taskId, write, { touchUpdatedAt: true })
          tx.createDoc(CRM_COLLECTIONS.ACTIVITIES, activityId, editActivity({ title, changes, by: i.by, at: i.now, taskId: i.taskId, turnTaskId: i.turnTaskId, summary: `Task edited from Ask: ${changes.map((c) => c.field).join(", ")}` }))
          tx.createDoc(CRM_COLLECTIONS.ACTIVITY_TRIAGE, activityId, { decision: "save", by: i.by, at: i.now, activity_id: activityId })
        },
      }
    },
  })
  return applied!
}

/**
 * The `record_edit` Activity for a task edit or its undo. Ask's carries `ask: { task }` (the turn); the connector's
 * carries `connector: { task, by, skill_version, assistant, client, ... }` (the edit's own ledger task and the call).
 */
export function editActivity(e: { title: string; changes: Change[]; by: string; at: string; taskId: string; turnTaskId: string; summary: string; undoOf?: string; collection?: string; connector?: Record<string, unknown>; visibility?: "business" | "private" }) {
  const from = { task: e.turnTaskId, ...(e.undoOf ? { undo_of: e.undoOf } : {}) }
  return {
    type: "record_edit",
    source: "manual",
    occurred_at: e.at,
    contact: {},
    summary: e.summary,
    change: e.changes.map((c) => ({ ...c, before: c.before ?? null, after: c.after ?? null })),
    visibility: e.visibility ?? "business",
    created_by: e.by,
    created_at: e.at,
    // What the edit was made to, and from where: read back by the undo, never shown on a timeline.
    record: { collection: e.collection ?? TASKS_COLLECTION, id: e.taskId, title: e.title },
    ...(e.connector ? { connector: { ...e.connector, ...from } } : { ask: from }),
  }
}

interface StoredEdit {
  type?: string
  created_by?: string
  created_at?: string
  change?: Change[]
  record?: { collection?: string; id?: string; title?: string }
  ask?: { task?: string; undo_of?: string }
  /** A connector edit: its ledger task, why (`reason`), and the comment it wrote (`note`), if any. */
  connector?: { task?: string; undo_of?: string; reason?: string; note?: string }
}

export interface UndoInput {
  db: AgentDb
  activityId: string
  /** The address of the person pressing Undo, and whether they are the founder. */
  by: string
  founder: boolean
  actor: string
  now: string
  /**
   * Whose edit ids this undo takes: Ask's (the default, the Ask panel's route) or the connector's (undo_task_edit).
   * Never both: each door puts back only its own edits (review M5).
   */
  source?: "ask" | "connector"
  /** The undoer's name, for the comment a connector undo writes. */
  byName?: string
  /** What a connector undo's Activity records about the call (by, skill_version, assistant, client). */
  connector?: Record<string, unknown>
}

/** The reason codes a connector edit records, so its undo names the same one. */
const CONNECTOR_EDIT_REASONS = ["task-edit", "task-reopened", "task-handed"]

/**
 * The comment a connector undo adds when the edit wrote a note or handed the row on, so the task's latest note never
 * says something the undo took back. Null for an edit that wrote neither.
 */
function undoComment(edit: StoredEdit, changes: Change[], i: UndoInput): Record<string, unknown> | null {
  const handed = edit.connector?.reason === "task-handed"
  if (!handed && !edit.connector?.note) return null
  const back = changes.find((c) => c.field === "assigned_to")?.before
  const content = handed
    ? `Hand-off undone: back to ${typeof back === "string" && back.trim() ? back.trim() : "its owner"}.`
    : `Undone: the change made with the earlier note (${changes.map((c) => c.field.replace(/_/g, " ")).join(", ")}) was put back.`
  const assistant = i.connector?.assistant
  return { id: undoActivityId(i.activityId), content, author_name: i.byName || i.by, author_email: i.by, created_at: i.now, ...(typeof assistant === "string" ? { assistant } : {}) }
}

/** Puts a task edit back. Refused after the window, for anyone but its maker or the founder, twice, or over a later change. */
export async function undoTaskEdit(i: UndoInput): Promise<{ taskId: string; title: string; ref: string | null; fields: string[] }> {
  const source = i.source ?? "ask"
  const m = (source === "connector" ? CONNECTOR_EDIT_ID : EDIT_ID).exec(i.activityId)
  if (!m) throw new AskRefused("There is nothing to undo.", 404)
  // The edit's ledger task (Ask's turn, or the connector edit's own) is inside its id; it is checked against the stored Activity below.
  const turnTaskId = m[1]
  let out: { taskId: string; title: string; ref: string | null; fields: string[] } | null = null
  await step(i.db, {
    taskId: turnTaskId,
    at: i.now,
    read: async (tx) => {
      const edit = await tx.getDoc<StoredEdit>(CRM_COLLECTIONS.ACTIVITIES, i.activityId)
      const undone = await tx.getDoc(CRM_COLLECTIONS.ACTIVITIES, undoActivityId(i.activityId))
      const current = edit?.record?.id ? await tx.getDoc<Record<string, unknown>>(TASKS_COLLECTION, edit.record.id) : null
      return { edit, undone, current }
    },
    decide: (_task, { edit, undone, current }) => {
      const madeOn = source === "connector" ? edit?.connector?.task : edit?.ask?.task
      if (!edit || edit.type !== "record_edit" || madeOn !== turnTaskId || edit.record?.collection !== TASKS_COLLECTION || !edit.record.id) throw new AskRefused("There is nothing to undo.", 404)
      if (edit.created_by !== i.by && !i.founder) throw new AskRefused("Only the person who made the change can undo it.", 403)
      if (!(Date.parse(i.now) - Date.parse(edit.created_at ?? "") <= UNDO_WINDOW_MS)) throw new AskRefused("Too late to undo. Change it on the task instead.", 409)
      if (undone) throw new AskRefused("That change was already undone.", 409)
      if (!current) throw new AskRefused("That task is gone.", 404)
      const changes = edit.change ?? []
      const moved = changes.find((c) => !same(current[c.field], c.after))
      if (moved) throw new AskRefused(`The task's ${moved.field} has changed since; change it on the task instead.`, 409)
      // A field that had no value before is removed again: null deletes it (lib/agent/ledger-server.ts mergeDoc).
      const write: Record<string, unknown> = Object.fromEntries(changes.map((c) => [c.field, c.before ?? null]))
      // An undo is a save too: it never leaves the row without its date or owner, and never brings a deferral back.
      const broken = savedTaskProblem(write)
      if (broken) throw new AskRefused(`That change is not undone here. ${broken}`, 409)
      // Undoing a reopen would close the row again: not for a security-check row, which stays open (TSK-115).
      if (closesSecurityRow(current, write.status)) {
        throw new AskRefused(`That change is not undone here: putting it back would close a security-check row, and ${SECURITY_ROW_CLOSERS}. It stays open; tell the founder.`, 403)
      }
      const taskId = edit.record.id
      const title = edit.record.title ?? taskId
      out = { taskId, title, ref: typeof current.ref === "string" ? current.ref : null, fields: changes.map((c) => c.field) }
      const reverse: Change[] = changes.map((c) => ({ field: c.field, before: c.after, after: c.before ?? null, winner: "crm" }))
      const undoId = undoActivityId(i.activityId)
      const connector = source === "connector"
      const said = connector ? undoComment(edit, changes, i) : null
      if (said) write.comments = [...(Array.isArray(current.comments) ? current.comments : []), said]
      const reason = connector ? (CONNECTOR_EDIT_REASONS.includes(edit.connector?.reason ?? "") ? edit.connector!.reason! : "task-edit") : "task-edit"
      return {
        // The connector's ledger names a task as `crm_tasks:<id>`, as its other writes do; Ask's by its id.
        fields: { kind: "edit_undone", actor: i.actor, refs: { activity: undoId, record: connector ? `${TASKS_COLLECTION}:${taskId}` : taskId }, hashes: { input: contentHash(reverse) }, reasonCode: reason },
        write: (tx) => {
          tx.mergeDoc(TASKS_COLLECTION, taskId, write, { touchUpdatedAt: true })
          tx.createDoc(CRM_COLLECTIONS.ACTIVITIES, undoId, editActivity({
            title, changes: reverse, by: i.by, at: i.now, taskId, turnTaskId,
            summary: `Undone from ${connector ? "the connector" : "Ask"}: ${reverse.map((c) => c.field).join(", ")}`, undoOf: i.activityId,
            ...(connector ? { connector: { ...(i.connector ?? {}), reason }, visibility: editVisibility(reverse) } : {}),
          }))
          tx.createDoc(CRM_COLLECTIONS.ACTIVITY_TRIAGE, undoId, { decision: "save", by: i.by, at: i.now, activity_id: undoId })
        },
      }
    },
  })
  return out!
}

/** The ledger entry for a triage made from Ask, or for its undo. The triage itself is written by the core service. */
export async function recordTriage(db: AgentDb, i: { turnTaskId: string; activityId: string; actor: string; now: string; undone?: boolean; decision?: string }): Promise<void> {
  await step(db, {
    taskId: i.turnTaskId,
    at: i.now,
    decide: (task) => {
      if (task.objective !== "ask") throw new LedgerRefused("not an Ask turn")
      return {
        fields: {
          kind: i.undone ? "edit_undone" : "edit_applied",
          actor: i.actor,
          refs: { activity: i.activityId, record: i.activityId },
          reasonCode: i.undone ? "triage-undo" : `triage-${i.decision ?? "decision"}`,
        },
      }
    },
  })
}

// ── The owner's stage changes, with Undo (founder, 2026-11-30: "his instruction is the approval") ──────────────────

/** Where a stage edit's Activity says it was made: not a collection, a marker the undo reads back. */
export const STAGE_RECORD = { opportunity: "stage:opportunity", person: "stage:person" } as const
export type StageKind = keyof typeof STAGE_RECORD

/**
 * Whether an owner's stage change can apply at once with Undo. Not when no Undo could put it back: a move to Won (the
 * win is reported to analytics at once), a person made a customer (a client never reverts), or a record with no stage
 * before. Those wait for his Confirm, as everyone else's moves do.
 */
export function stageUndoable(kind: StageKind, from: string | null, to: string): boolean {
  if (from === null) return false
  if (kind === "opportunity" && to === "closed_won") return false
  if (kind === "person" && to === "customer") return false
  return true
}

/** The record of a stage change already applied (through the existing paths), with its ledger entry. Returns the Undo's id. */
export async function recordStageEdit(i: { db: AgentDb; turnTaskId: string; n: number; kind: StageKind; id: string; name: string; from: string; to: string; by: string; actor: string; now: string }): Promise<string> {
  const activityId = editActivityId(i.turnTaskId, i.n)
  const changes: Change[] = [{ field: "stage", before: i.from, after: i.to, winner: "crm" }]
  await step(i.db, {
    taskId: i.turnTaskId,
    at: i.now,
    decide: () => ({
      fields: { kind: "edit_applied", actor: i.actor, refs: { activity: activityId, record: i.id }, hashes: { input: contentHash(changes) }, reasonCode: `stage-${i.kind}` },
      write: (tx) => {
        tx.createDoc(CRM_COLLECTIONS.ACTIVITIES, activityId, editActivity({ title: i.name, changes, by: i.by, at: i.now, taskId: i.id, turnTaskId: i.turnTaskId, summary: `Stage changed from Ask: ${i.from} → ${i.to}`, collection: STAGE_RECORD[i.kind] }))
        tx.createDoc(CRM_COLLECTIONS.ACTIVITY_TRIAGE, activityId, { decision: "save", by: i.by, at: i.now, activity_id: activityId })
      },
    }),
  })
  return activityId
}

/**
 * Puts an owner's stage change back, within the window, by its maker or the founder, once, and only while the record is
 * still at the stage Ask moved it to. The move back goes through the same path as the move (`apply`).
 */
export async function undoStageEdit(i: UndoInput & { current: (kind: StageKind, id: string) => Promise<{ from: string | null } | null>; apply: (kind: StageKind, id: string, to: string) => Promise<void> }): Promise<{ id: string; title: string }> {
  const m = EDIT_ID.exec(i.activityId)
  if (!m) throw new AskRefused("There is nothing to undo.", 404)
  const turnTaskId = m[1]
  const { edit, undone } = await i.db.run(async (tx) => ({
    edit: await tx.getDoc<StoredEdit>(CRM_COLLECTIONS.ACTIVITIES, i.activityId),
    undone: await tx.getDoc(CRM_COLLECTIONS.ACTIVITIES, undoActivityId(i.activityId)),
  }))
  const kind = (Object.keys(STAGE_RECORD) as StageKind[]).find((k) => STAGE_RECORD[k] === edit?.record?.collection)
  const change = edit?.change?.[0]
  if (!edit || edit.type !== "record_edit" || edit.ask?.task !== turnTaskId || !kind || !edit.record?.id || !change || typeof change.before !== "string") throw new AskRefused("There is nothing to undo.", 404)
  if (edit.created_by !== i.by && !i.founder) throw new AskRefused("Only the person who made the change can undo it.", 403)
  if (!(Date.parse(i.now) - Date.parse(edit.created_at ?? "") <= UNDO_WINDOW_MS)) throw new AskRefused("Too late to undo. Change the stage on the record instead.", 409)
  if (undone) throw new AskRefused("That change was already undone.", 409)
  const id = edit.record.id
  const title = edit.record.title ?? id
  const now = await i.current(kind, id)
  if (!now) throw new AskRefused("That record is gone.", 404)
  if (now.from !== change.after) throw new AskRefused("The stage has changed since; change it on the record instead.", 409)
  await i.apply(kind, id, change.before)
  const reverse: Change[] = [{ field: "stage", before: change.after, after: change.before, winner: "crm" }]
  const undoId = undoActivityId(i.activityId)
  await step(i.db, {
    taskId: turnTaskId,
    at: i.now,
    decide: () => ({
      fields: { kind: "edit_undone", actor: i.actor, refs: { activity: undoId, record: id }, hashes: { input: contentHash(reverse) }, reasonCode: `stage-${kind}` },
      write: (tx) => {
        tx.createDoc(CRM_COLLECTIONS.ACTIVITIES, undoId, editActivity({ title, changes: reverse, by: i.by, at: i.now, taskId: id, turnTaskId, summary: `Undone from Ask: stage ${String(change.after)} → ${change.before}`, undoOf: i.activityId, collection: STAGE_RECORD[kind] }))
        tx.createDoc(CRM_COLLECTIONS.ACTIVITY_TRIAGE, undoId, { decision: "save", by: i.by, at: i.now, activity_id: undoId })
      },
    }),
  })
  return { id, title }
}

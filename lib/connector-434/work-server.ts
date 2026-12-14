/**
 * The 434 connector's working tools, the reads and writes (lib/connector-434/work.ts decides; Polí slice 2).
 *
 * Each write is one transaction (lib/agent/ledger-server.ts `AgentDb.run`): the CRM write, its ledger task and the
 * task's entries commit together, or nothing does.
 *  - create_task: `task_created`, `run_started`, `edit_applied` (refs.record = the CRM task, reason `task-created`),
 *    then `done`. The task's short reference is taken from its counter in the same transaction.
 *  - save_draft: `task_created`, `run_started`, `draft_queued` (refs.record = the CRM task, hashes.draft), then `done`.
 *  - log_sent_email: the message is stored in full first (lib/core-model/messages-server.ts, one record linked to the
 *    Person, write-once by its Gmail id), then the task is completed with `task_created`, `run_started`, `sent`
 *    (refs.record = the task, refs.activity = the message record, hashes.sent), then `done`. Logging the same send
 *    twice changes nothing the second time.
 *  - close_task (founder, 2026-12-01): the task completed, its note kept as a comment by the closer, a `closed` mark;
 *    `task_created`, `run_started`, `edit_applied` (refs.record = the task, reason `task-closed`, or
 *    `task-closed-for-other` when an admin closes someone else's; hashes.input = the note's hash), then `done`.
 *  - log_email (founder, 2026-12-01): an email sent with no task, stored like log_sent_email's, then `task_created`,
 *    `run_started`, `sent` (refs.activity = the message record, hashes.sent), then `done`. A repeat changes nothing.
 *  - add_task_note (Polí slice 4; founder, 2026-12-05): a progress or result note on a task the caller owns or is
 *    assigned, kept as their comment; `task_created`, `run_started`, `edit_applied` (refs.record = the task, reason
 *    `task-noted`, hashes.input = the note's hash), then `done`.
 * No new ledger kind or collection.
 *
 * Slack (Polí slice 4, decision D2): a caller built by the Slack route carries `via: "slack-command"`, and its writes pass
 * that in place of a skill version. The gate then skips only the version check; Stop all, Chief of Staff off and the
 * hourly limit apply exactly as they do to an assistant.
 *
 * Slice A (founder, 2026-12-02, "approve"): every write first checks its skill_version against the published Chief of
 * Staff version the connector serves (lib/connector-434/sop.ts), failing closed. save_draft refuses a draft that breaks
 * the founder's sign-off or holds a wrapped link; log_sent_email and log_email, whose mail has already gone, record
 * either as `flags` (on the task's `sent` mark, and as the ledger's `sent` entry's reason code).
 *
 * Server only. `WorkDeps` is injectable so the tests run on the in-memory store.
 */
import { advance, buildEntry, newTask, type AgentTask } from "../agent/ledger"
import type { AgentDb } from "../agent/ledger-server"
import { REF_COUNTER_COLLECTION, formatRef, nextNumberFrom, refCounterDocId } from "../record-refs"
import {
  CLOSE_OBJECTIVE, CREATE_OBJECTIVE, NOTE_OBJECTIVE, SLACK_VIA, checkNote, noteComment, noteRefusal, provenance, type AddNoteInput, type Via, DRAFT_OBJECTIVE, FOUNDER_TODO_SOURCES, LOGGED_OBJECTIVE, SENT_OBJECTIVE, checkClose, checkLogEmail, closeComment, closeRefusal, isOwnTask, WORK_SKILL, WRITES_PER_HOUR, WorkRefused, canSend, checkCreate, checkDraft, checkSent, connectorTaskRecord,
  draftRefusal, messageKey, openTaskPage, openTaskRows, replyDraftRecord, sentMark, sentRefusal, workAllowed, writesInLastHour, TASK_READ_CAP,
  type CloseTaskInput, type ClosedMark, type Closer, type LogEmailInput, type CreateTaskInput, type LogSentInput, type OpenTaskPage, type SaveDraftInput,
} from "./work"
import type { MessageInput } from "../core-model/messages"
import type { RecordOutcome } from "../core-model/messages-server"
import { assistantReplyMessage } from "../core-model/message-paths"
import { versionRefusal } from "./sop"
import { draftFlags, draftRuleProblem, flagReason, type DraftFlag } from "./draft-rules"

export const CRM_TASKS = "crm_tasks"

/** Who is calling, as the writes record them. */
export interface WorkCaller {
  /** The ledger actor: "founder" or "member:<roster id>". */
  actor: string
  /** Their own address, the sender of what their assistant sends from their Gmail. */
  email: string
  /** Their name as tasks are assigned (`assigned_to`, the roster record's name). */
  assignee: string
  /** Whether their role closes anyone's task (lib/connector-434/work.ts CLOSE_ANY_ROLES). */
  admin?: boolean
  /** Set only by the Slack route: the caller is a verified Slack member running a fixed command (decision D2). */
  via?: Via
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
  /** Stores a message in full on the CRM (lib/core-model/messages-server.ts recordMessage). */
  recordMessage: (m: MessageInput) => Promise<RecordOutcome>
  /**
   * The published Chief of Staff version the connector serves now (lib/connector-434/sop.ts), or null when it cannot be
   * read. Every write is refused unless its skill_version equals it (fails closed).
   */
  publishedVersion: () => Promise<string | null>
}

/** Whether the caller is the founder, whose drafts and sends carry his sign-off. */
const isFounder = (caller: WorkCaller) => caller.actor === "founder"

async function gate(deps: WorkDeps, caller: WorkCaller, skillVersion: string): Promise<string> {
  if (skillVersion === SLACK_VIA) {
    // Only the Slack route's caller may write under the Slack provenance; skillVersionOf never returns it otherwise.
    if (caller.via !== SLACK_VIA) throw new WorkRefused("That provenance is for Slack commands only. Nothing was written.", "sop-not-loaded")
  } else {
    const stale = versionRefusal(skillVersion, await deps.publishedVersion().catch(() => null))
    if (stale) throw stale
  }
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

/** What my_open_tasks returns: `can_send`, one page of the caller's open tasks and how it stands against all of them. */
export type MyOpenTasks = { can_send: boolean; read_capped?: true } & OpenTaskPage

/**
 * my_open_tasks: the caller's own open tasks (for the founder, also his To do's Polí and security rows), a page at a time
 * (`cursor` is the last page's `next_cursor`), and `can_send`: whether their assistant may send now. Read it immediately
 * before every send; false while Stop all is on or `chief-of-staff` is off.
 *
 * Every open row is reachable and none is cut silently (founder, 2026-12-14: "Yes, if fix ships first"). Each read takes
 * up to TASK_READ_CAP tasks, closed ones included (the store filters only by assignee or source); one that reaches the
 * cap is reported as `read_capped` with a notice, rather than dropping rows as the old limits of 500 and 200 could.
 */
export async function listMyOpenTasks(deps: WorkDeps, caller: WorkCaller, ref?: string, cursor?: string): Promise<MyOpenTasks> {
  // The founder's To do also holds Polí's and the security check's rows, which carry no assignee: read them by source.
  const sources = caller.actor === "founder" ? FOUNDER_TODO_SOURCES : []
  const [controls, ...reads] = await Promise.all([
    deps.controls(),
    deps.tasksWhere("assigned_to", caller.assignee, TASK_READ_CAP + 1),
    ...sources.map((src) => deps.tasksWhere("source", src, TASK_READ_CAP + 1)),
  ])
  const readCapped = reads.some((r) => r.length > TASK_READ_CAP)
  const rows = openTaskRows(reads.flat(), caller.assignee, ref, sources)
  const page = openTaskPage(rows, cursor || undefined, readCapped)
  const { tasks, ...counts } = page
  // The counts and any notice come before the rows, so an assistant reads them first.
  return { can_send: canSend(controls), ...(readCapped ? { read_capped: true as const } : {}), ...counts, tasks }
}

/** create_task: one task assigned to the caller. Returns its reference and id. */
export async function createConnectorTask(deps: WorkDeps, caller: WorkCaller, input: CreateTaskInput): Promise<{ ref: string; id: string }> {
  const c = checkCreate(input, caller.actor, caller.via)
  const now = await gate(deps, caller, c.skillVersion)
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
  const now = await gate(deps, caller, d.skillVersion)
  // The founder's sign-off and no wrapped links (lib/connector-434/draft-rules.ts): a draft that breaks either is refused.
  const problem = draftRuleProblem(d.body, isFounder(caller))
  if (problem) throw new WorkRefused(problem, "draft-rules")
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

/**
 * log_sent_email: the reply the caller's assistant just sent from their own Gmail, on their instruction. Stored in full on
 * the CRM, the task completed, the ledger written. Returns the task's reference and the message record's id.
 */
export async function logSentEmail(deps: WorkDeps, caller: WorkCaller, input: LogSentInput): Promise<{ ref: string; recorded: true; activity: string; completed: boolean; repeat: boolean; flags: DraftFlag[] }> {
  const now0 = deps.now()
  const c = checkSent(input, now0)
  const now = await gate(deps, caller, c.skillVersion)
  // The mail has gone: a rule it broke is recorded, not refused.
  const flags = draftFlags(c.text, isFounder(caller))
  const found = await deps.tasksWhere("ref", c.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const first = sentRefusal(found[0]?.data ?? null, caller.assignee, c.messageId)
  if (first instanceof WorkRefused) throw first
  const id = found[0].id
  // The message first: write-once by its Gmail id, so a retry after a failed step below stores nothing twice.
  const recorded = await deps.recordMessage(assistantReplyMessage({ from: caller.email, to: c.to, cc: c.cc, subject: c.subject, text: c.text, messageId: c.messageId, at: c.sentAt, sentBy: caller.actor }))
  if (!recorded.recorded) throw new WorkRefused("The email was sent but could not be stored on the CRM. Nothing else changed; call log_sent_email again.", "record-failed")
  if (first === "repeat") return { ref: c.ref, recorded: true, activity: recorded.id, completed: false, repeat: true, flags }
  const record = `${CRM_TASKS}:${id}`
  const taskId = `connector-sent-${id}-${messageKey(c.messageId).slice(0, 16)}`
  return deps.db.run(async (tx) => {
    const current = await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id)
    const existing = await tx.getTask(taskId)
    const again = sentRefusal(current, caller.assignee, c.messageId)
    if (again instanceof WorkRefused) throw again
    if (again === "repeat" || existing) return { ref: c.ref, recorded: true as const, activity: recorded.id, completed: false, repeat: true, flags }
    const reasonCode = flagReason(flags)
    const { task, entries } = ledgerTask(taskId, SENT_OBJECTIVE, "log-sent", record, caller, now, { kind: "sent", actor: caller.actor, refs: { record, activity: recorded.id }, hashes: { sent: c.hash }, ...(reasonCode ? { reasonCode } : {}) })
    tx.mergeDoc(CRM_TASKS, id, { status: "completed", completed_date: now, sent: { ...sentMark(c, caller.actor, recorded.id), ...(flags.length ? { flags } : {}) } }, { touchUpdatedAt: true })
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ref: c.ref, recorded: true as const, activity: recorded.id, completed: true, repeat: false, flags }
  })
}

/** Who is closing, for closeRefusal. The founder's To do rows with no assignee are his own. */
const closerOf = (caller: WorkCaller): Closer => ({ assignee: caller.assignee, admin: !!caller.admin, founderSources: caller.actor === "founder" ? FOUNDER_TODO_SOURCES : [] })

/**
 * close_task: complete one task with a note. The caller's own task; an admin's, anyone's. The note is kept on the task as
 * the closer's comment, the task records who closed it, and the ledger records it. Returns the reference.
 */
export async function closeConnectorTask(deps: WorkDeps, caller: WorkCaller, input: CloseTaskInput): Promise<{ ref: string; closed: true; for_other: boolean }> {
  const c = checkClose(input, caller.via)
  const now = await gate(deps, caller, c.skillVersion)
  const found = await deps.tasksWhere("ref", c.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const who = closerOf(caller)
  const refused = closeRefusal(found[0]?.data ?? null, who)
  if (refused) throw refused
  const id = found[0].id
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Read again inside the transaction: the task may have been closed or reassigned since.
    const current = await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id)
    const again = closeRefusal(current, who)
    if (again) throw again
    const forOther = !isOwnTask(current!, who)
    const { task, entries } = ledgerTask(`connector-close-${id}-${Date.parse(now)}`, CLOSE_OBJECTIVE, "close-task", record, caller, now, {
      kind: "edit_applied", actor: caller.actor, refs: { record }, reasonCode: forOther ? "task-closed-for-other" : "task-closed", hashes: { input: c.hash },
    })
    const comments = Array.isArray(current!.comments) ? current!.comments : []
    const closed: ClosedMark = { at: now, by: caller.actor, for_other: forOther, note_hash: c.hash, ...provenance(c.skillVersion) }
    tx.mergeDoc(CRM_TASKS, id, {
      status: "completed",
      completed_date: now,
      closed,
      comments: [...comments, closeComment(c, { name: caller.assignee, email: caller.email }, `close-${Date.parse(now)}`, now)],
    }, { touchUpdatedAt: true })
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ref: c.ref, closed: true as const, for_other: forOther }
  })
}

/**
 * add_task_note: a progress or result note on a task the caller owns or is assigned, kept as their comment. Returns the
 * reference. Changes nothing else on the task.
 */
export async function addTaskNote(deps: WorkDeps, caller: WorkCaller, input: AddNoteInput): Promise<{ ref: string; noted: true; kind: string }> {
  const c = checkNote(input, caller.via)
  const now = await gate(deps, caller, c.skillVersion)
  const found = await deps.tasksWhere("ref", c.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const who = closerOf(caller)
  const refused = noteRefusal(found[0]?.data ?? null, who)
  if (refused) throw refused
  const id = found[0].id
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Read again inside the transaction: the task may have been closed or reassigned since.
    const current = await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id)
    const again = noteRefusal(current, who)
    if (again) throw again
    const { task, entries } = ledgerTask(`connector-note-${id}-${c.hash.slice(0, 12)}-${Date.parse(now)}`, NOTE_OBJECTIVE, "add-note", record, caller, now, {
      kind: "edit_applied", actor: caller.actor, refs: { record }, reasonCode: "task-noted", hashes: { input: c.hash },
    })
    const comments = Array.isArray(current!.comments) ? current!.comments : []
    tx.mergeDoc(CRM_TASKS, id, { comments: [...comments, noteComment(c, { name: caller.assignee, email: caller.email }, `note-${Date.parse(now)}`, now)] }, { touchUpdatedAt: true })
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ref: c.ref, noted: true as const, kind: c.kind }
  })
}

/**
 * log_email: an email the caller sent from their own Gmail with no task for it, stored in full on the CRM and linked to
 * the contact by address. Completes nothing. Returns the message record's id.
 */
export async function logEmail(deps: WorkDeps, caller: WorkCaller, input: LogEmailInput): Promise<{ recorded: true; activity: string; repeat: boolean; flags: DraftFlag[] }> {
  const c = checkLogEmail(input, deps.now())
  const now = await gate(deps, caller, c.skillVersion)
  const flags = draftFlags(c.text, isFounder(caller))
  const recorded = await deps.recordMessage(assistantReplyMessage({ from: caller.email, to: c.to, cc: c.cc, subject: c.subject, text: c.text, messageId: c.messageId, at: c.sentAt, sentBy: caller.actor }))
  if (!recorded.recorded) throw new WorkRefused("The email was sent but could not be stored on the CRM. Nothing changed; call log_email again.", "record-failed")
  const activity = `crm_activities:${recorded.id}`
  const taskId = `connector-logged-${messageKey(c.messageId).slice(0, 24)}`
  return deps.db.run(async (tx) => {
    if (await tx.getTask(taskId)) return { recorded: true as const, activity: recorded.id, repeat: true, flags }
    const reasonCode = flagReason(flags)
    const { task, entries } = ledgerTask(taskId, LOGGED_OBJECTIVE, "log-email", activity, caller, now, { kind: "sent", actor: caller.actor, refs: { record: activity, activity: recorded.id }, hashes: { sent: c.hash }, ...(reasonCode ? { reasonCode } : {}) })
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { recorded: true as const, activity: recorded.id, repeat: false, flags }
  })
}

/** The live store and switch. `publishedVersion` is the connector's served Chief of Staff version (app/api/434/mcp/route.ts). */
export async function liveWorkDeps(publishedVersion: () => Promise<string | null>): Promise<WorkDeps> {
  const [{ getDb }, { firestoreAgentDb }, { readAgentControls }, { AGENT_TASKS_COLLECTION }, { recordMessage }] = await Promise.all([
    import("../firebase-admin"), import("../agent/ledger-server"), import("../agent/controls"), import("../agent/ledger"), import("../core-model/messages-server"),
  ])
  const db = getDb()
  return {
    db: firestoreAgentDb(),
    now: () => new Date().toISOString(),
    newId: () => db.collection(CRM_TASKS).doc().id,
    controls: () => readAgentControls(),
    recentTasks: async (since) => (await db.collection(AGENT_TASKS_COLLECTION).where("createdAt", ">=", since).limit(1000).get()).docs.map((x) => x.data()),
    tasksWhere: async (field, value, limit) => (await db.collection(CRM_TASKS).where(field, "==", value).limit(limit).get()).docs.map((x) => ({ id: x.id, data: x.data() })),
    recordMessage: (m) => recordMessage(m),
    publishedVersion,
  }
}

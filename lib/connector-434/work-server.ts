/**
 * The 434 connector's working tools, the reads and writes (lib/connector-434/work.ts decides; Polí slice 2).
 *
 * Each write is one transaction (lib/agent/ledger-server.ts `AgentDb.run`): the CRM write, its ledger task and the
 * task's entries commit together, or nothing does. It also counts the hour's writes again (`countHour`), so two calls at
 * once cannot both pass the hourly limit (TSK-83). Not log_sent_email and log_email, whose mail has already gone: only
 * `gate` holds them to the limit. Nor undo_task_edit, which adds no ledger task to count.
 *  - create_task: `task_created`, `run_started`, `edit_applied` (refs.record = the CRM task, reason `task-created`),
 *    then `done`. The task's short reference is taken from its counter in the same transaction, which also counts the
 *    hour's writes and looks for an open task with the same source_key, so two calls at once cannot both pass (TSK-83).
 *  - save_draft: `task_created`, `run_started`, `draft_queued` (refs.record = the CRM task, hashes.draft), then `done`.
 *  - log_sent_email: the message is stored in full first (lib/core-model/messages-server.ts, one record linked to the
 *    Person, write-once by its Gmail id), then the task is completed with `task_created`, `run_started`, `sent`
 *    (refs.record = the task, refs.activity = the message record, hashes.sent), then `done`. Logging the same send
 *    twice changes nothing the second time.
 *  - close_task (founder, 2026-12-01): the task completed, its note kept as a comment by the closer, a `closed` mark;
 *    `task_created`, `run_started`, `edit_applied` (refs.record = the task, reason `task-closed`, or
 *    `task-closed-for-other` when an admin closes someone else's; hashes.input = the note's hash), then `done`.
 *    Never an open security-check row (TSK-115): close_task, log_sent_email and an undo refuse it, `security-row`, on
 *    the first read and again inside the transaction. The security check or the founder in the drawer closes it.
 *  - log_email (founder, 2026-12-01): an email sent with no task, stored like log_sent_email's, then `task_created`,
 *    `run_started`, `sent` (refs.activity = the message record, hashes.sent), then `done`. A repeat changes nothing.
 *  - add_task_note (Polí slice 4; founder, 2026-12-05): a progress or result note on a task the caller owns or is
 *    assigned, kept as their comment; `task_created`, `run_started`, `edit_applied` (refs.record = the task, reason
 *    `task-noted`, hashes.input = the note's hash), then `done`.
 *  - update_task (To do hand-off fix; the founder's "Approve", 2026-12-14): the task's changed fields, a `record_edit`
 *    Activity with each field before and after (lib/ask/edits.ts planTaskEdit, as the Ask panel's edit), its `save`
 *    triage, and any note as the caller's comment; `task_created`, `run_started`, `edit_applied` (refs.activity = the
 *    Activity, refs.record = the task, hashes.input = the changes' hash, reason `task-edit` or `task-reopened`), then
 *    `done`. All of it in one transaction, on the caller's own task, every rule read again inside it.
 *  - hand_task_to_teammate (the founder alone, on his quoted words): `assigned_to` and no `next_owner`, the Activity
 *    with the quote, a comment saying so; the same entries, reason `task-handed`.
 *  - undo_task_edit: within two minutes, by its maker or the founder, once, never over a later change: the fields back
 *    and `edit_undone` on the edit's own ledger task (lib/ask/edits.ts undoTaskEdit). Not stopped by Stop all or Chief
 *    of Staff off: putting a change back is always allowed (review M5); the version check and the hourly limit apply.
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
import { advance, buildEntry, canMove, newTask, type AgentTask } from "../agent/ledger"
import { step, type AgentDb, type AgentTx } from "../agent/ledger-server"
import { REF_COUNTER_COLLECTION, formatRef, nextNumberFrom, parseRef, refCounterDocId } from "../record-refs"
import {
  CLOSE_OBJECTIVE, CREATE_OBJECTIVE, NOTE_OBJECTIVE, SLACK_VIA, checkNote, noteComment, noteRefusal, provenance, type AddNoteInput, type Via, DRAFT_OBJECTIVE, FOUNDER_TODO_SOURCES, LOGGED_OBJECTIVE, SENT_OBJECTIVE, checkClose, checkLogEmail, closeComment, closeRefusal, isOwnTask, WORK_SKILL, WRITES_PER_HOUR, WorkRefused, canSend, checkCreate, checkDraft, checkSent, connectorTaskRecord,
  draftRefusal, messageKey, openTaskPage, openTaskRows, replyDraftRecord, sentMark, sentRefusal, workAllowed, writesInLastHour, TASK_READ_CAP,
  type CloseTaskInput, type ClosedMark, type Closer, type LogEmailInput, type CreateTaskInput, type LogSentInput, type OpenTaskPage, type SaveDraftInput,
  CONTACT_TOOLS_FLOOR, DEAL_TOOLS_FLOOR, HOUR_MS, contactToolsOffered, dealToolsOffered,
  CONNECTOR_TASK_FIELDS, CREATE_TASK_TOOL_INPUTS, HAND_OBJECTIVE, HAND_TASK_FIELDS, TASK_TOOLS_FLOOR, UPDATE_OBJECTIVE, checkHandOff, checkNextOwnerFilter, checkUndo, checkUpdate,
  descriptionHashOf, handComment, handRefusal, isListedFor, matchesNextOwner, taskDetailRow, taskToolsOffered, updateNoteComment, updateRefusal, usesTaskToolInputs,
  type HandOffInput, type NextOwnerFilter, type OpenTaskRow, type TaskDetailRow, type UndoEditInput, type UpdateTaskInput,
} from "./work"
import { CRM_COLLECTIONS } from "../../types/crm-types"
import { AskRefused, connectorEditTaskId, editActivity, editActivityId, editVisibility, isConnectorEditId, planTaskEdit, undoTaskEdit, type Change, type TaskEditPlan, type TaskPatch } from "../ask/edits"
import { UNDO_WINDOW_MS } from "../ask/policy"
import { contentHash } from "../send-approval"
import { isOpenTask } from "../task-rule"
import { NEXT_OWNER_CLIENTS, NextOwnerRefused, checkNextOwnerInput, nameKey, nextOwnerForViewer, normalizeNextOwner, sameNextOwner, stampNextOwner, type NextOwner, type NextOwnerRules } from "../next-owner"
import type { VisibilityViewer } from "../core-model/visibility"
import { createdHisRow, isFounderRow, maySeeTask, type FounderRowKeys, type TaskViewer } from "../founder-rows"
import { dealViewerAt, maySeeDeal } from "../deal-owners"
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
  /** Their admin role, for what they may see of a linked Person (lib/core-model/visibility.ts). Set by the MCP route. */
  role?: string
  /** The client the token proves (`claude`, `chatgpt`), stamped beside what the assistant claims. Set by the MCP route. */
  client?: string
  /** Whether their roster record holds the deal tools' entry (lib/connector-434/permissions.ts DEAL_PERMISSION). */
  deals?: boolean
}

/** A ledger task, as far as the limits and the locks read it. */
export interface RecentTask {
  requestedBy?: unknown
  objective?: unknown
  createdAt?: unknown
  state?: unknown
  lineage?: { event?: unknown }
}

export interface WorkDeps {
  db: AgentDb
  now: () => string
  newId: () => string
  /** The kill switch now (lib/agent/controls.ts readAgentControls). */
  controls: () => Promise<{ stopped: boolean; skills: Record<string, string> }>
  /** Ledger tasks created since a time (any requester; filtered here). */
  recentTasks: (sinceIso: string) => Promise<RecentTask[]>
  /** CRM tasks with one field equal to a value, at most `limit`. */
  tasksWhere: (field: string, value: string, limit: number) => Promise<{ id: string; data: Record<string, unknown> }[]>
  /** Every open CRM task, whoever's, and whether any was left out (lib/agent/poli-server.ts readOpenDocs). */
  openTasks: () => Promise<{ docs: { id: string; data: Record<string, unknown> }[]; capped: boolean }>
  /** Stores a message in full on the CRM (lib/core-model/messages-server.ts recordMessage). */
  recordMessage: (m: MessageInput) => Promise<RecordOutcome>
  /**
   * The published Chief of Staff version the connector serves now (lib/connector-434/sop.ts), or null when it cannot be
   * read. Every write is refused unless its skill_version equals it (fails closed).
   */
  publishedVersion: () => Promise<string | null>
  /**
   * The reads the task tools need (lib/next-owner-server.ts and the CRM). Each is optional so a caller that offers none
   * of them (Slack) builds no more than before; a task tool whose read is missing refuses rather than guess.
   */
  /** Agent ids a next owner may name: the catalog's active skills and the reserved ids. */
  agentIds?: () => Promise<string[]>
  /** The rules a next_owner is checked against: agent ids and the active roster's names. */
  nextOwnerRules?: () => Promise<NextOwnerRules>
  /** Whether a linked Person is private, after checking the setter may see it; throws NextOwnerRefused otherwise. */
  personPrivate?: (personId: string, viewer: VisibilityViewer) => Promise<boolean>
  /** The record an OPP reference names (crm_clients), or null. Whether it is an opportunity is read in the transaction. */
  opportunityByRef?: (ref: string) => Promise<{ id: string } | null>
  /** The OPP references of these records, by id, for my_open_tasks' rows. */
  opportunityRefs?: (ids: string[]) => Promise<Record<string, string>>
  /** The names of the roster's active members (crm_team_members), for a hand-off. */
  rosterNames?: () => Promise<string[]>
  /**
   * The founder's keys (lib/founder-rows-server.ts readFounderRowKeys): his rows reach no one else (TSK-113). Read only
   * for a caller who is not the founder; missing or unreadable, such a caller's task reads and writes are refused.
   */
  founderRowKeys?: () => Promise<FounderRowKeys>
}

/** The start of the hour the limits count over. */
export const hourBefore = (now: string): string => new Date(Date.parse(now) - HOUR_MS).toISOString()

/** Whether the caller is the founder, whose drafts and sends carry his sign-off. */
const isFounder = (caller: WorkCaller) => caller.actor === "founder"

/** Refused below a floor: the tool or input is not offered under an SOP that does not document it (review H3). */
const notOffered = (published: string | null, floor: string = TASK_TOOLS_FLOOR) =>
  new WorkRefused(`That tool or input comes with Chief of Staff ${floor}; the published version is ${published ?? "unreadable"}. Nothing was written.`, "not-offered")

/** Which floor a call is held to: true for the task tools and their inputs, or the contact or deal tools' own. */
type Floor = boolean | "contacts" | "deals"

/** The version (or Slack's provenance), then the floor. The part of `gate` a read of the contact or deal tools also passes. */
export async function versionGate(deps: Pick<WorkDeps, "publishedVersion">, caller: WorkCaller, skillVersion: string, floor: Floor = false): Promise<void> {
  const [offered, from] = floor === "deals" ? [dealToolsOffered, DEAL_TOOLS_FLOOR]
    : floor === "contacts" ? [contactToolsOffered, CONTACT_TOOLS_FLOOR]
    : [taskToolsOffered, TASK_TOOLS_FLOOR]
  if (skillVersion === SLACK_VIA) {
    // Only the Slack route's caller may write under the Slack provenance; skillVersionOf never returns it otherwise.
    if (caller.via !== SLACK_VIA) throw new WorkRefused("That provenance is for Slack commands only. Nothing was written.", "sop-not-loaded")
    // Slack has no SOP version to hold a floor against, so it gets none of the tools or inputs behind one.
    if (floor) throw notOffered(null, from)
  } else {
    const published = await deps.publishedVersion().catch(() => null)
    const stale = versionRefusal(skillVersion, published)
    if (stale) throw stale
    if (floor && !offered(published)) throw notOffered(published, from)
  }
}

/** The hourly write limit's refusal, in one place for `gate` and `countHour`. */
export const writeLimit = () => new WorkRefused(`You have made ${WRITES_PER_HOUR} writes in the last hour, the limit. Try again later.`, "rate-limited")

/**
 * Every write's checks, in order: the version (or Slack's provenance), the floor for the tools and inputs behind one,
 * the switch (Stop all, Chief of Staff off) unless `obeySwitch` is false (an Undo), and the hourly limit.
 */
export async function gate(deps: WorkDeps, caller: WorkCaller, skillVersion: string, opts: { floor?: Floor; obeySwitch?: boolean } = {}): Promise<string> {
  await versionGate(deps, caller, skillVersion, opts.floor)
  if (opts.obeySwitch !== false) {
    const off = workAllowed(await deps.controls())
    if (off) throw off
  }
  const now = deps.now()
  if (writesInLastHour(await deps.recentTasks(hourBefore(now)), caller.actor, now) >= WRITES_PER_HOUR) throw writeLimit()
  return now
}

/** One document every counted write touches in its counting transaction, so two at once are counted one after the other. */
const COUNT_GUARD = "connector_contact_writes"

/**
 * This hour's ledger tasks, read inside a transaction and refused at the hourly limit. Every transaction that counts
 * reads COUNT_GUARD here and writes it with its own writes (`markCounted`), so one that commits in between makes this
 * one count again.
 */
async function countHour(deps: WorkDeps, caller: WorkCaller, tx: AgentTx, now: string): Promise<RecentTask[]> {
  await tx.getDoc(REF_COUNTER_COLLECTION, COUNT_GUARD)
  const recent = await deps.recentTasks(hourBefore(now))
  if (writesInLastHour(recent, caller.actor, now) >= WRITES_PER_HOUR) throw writeLimit()
  return recent
}

/** The other half of `countHour`: the guard's write, made with the transaction's other writes. */
const markCounted = (tx: AgentTx, taskId: string, now: string) =>
  tx.mergeDoc(REF_COUNTER_COLLECTION, COUNT_GUARD, { last: taskId, updated_at: now })

export interface CountedWrite<T> {
  /** Names the ledger task's id and the log lines: "contact" or "deal". */
  noun: string
  objective: string
  /** The record's collection, and its id when it exists already. */
  collection: string
  about?: string
  reasonCode: string
  /** Any further refusal over the hour's ledger tasks: a limit of its own, or the same write already under way. */
  refuse?: (recent: RecentTask[], now: string) => WorkRefused | null
  write: () => Promise<T>
  /** The write's error as a refusal in fixed words: a service's own message can hold a name or an amount. */
  asRefusal: (e: unknown) => WorkRefused
  /** Written in the transaction that closes the ledger task, for a service that keeps no history of its own. */
  history?: (out: T, taskId: string) => (tx: AgentTx) => void
}

/**
 * One write through a CRM service, with its ledger: the contact tools and the deal tools. The task is recorded first,
 * `running`, in a transaction that counts this hour's ledger tasks (`countHour`). It is then closed as `done` or
 * `failed`. `closed` false: the write is made, and its closing entry, with any `history`, is not.
 */
export async function countedWrite<T extends { id: string }>(deps: WorkDeps, caller: WorkCaller, w: CountedWrite<T>): Promise<{ out: T; closed: boolean }> {
  const now = deps.now()
  const taskId = `connector-${w.noun}-${deps.newId()}`
  const event = `${w.collection}:${w.about ?? "new"}`
  const counted = deps.db.run(async (tx) => {
    // The switch once more: the reads before this took seconds, and a task that does not exist yet cannot be cancelled.
    const off = workAllowed(await deps.controls())
    if (off) throw off
    const recent = await countHour(deps, caller, tx, now)
    const refused = w.refuse?.(recent, now)
    if (refused) throw refused
    let task = newTask({ id: taskId, property: "434", objective: w.objective, workflow: `${WORK_SKILL}/${w.objective.replace(/^connector-/, "")}`, budgetUsd: 0, lineage: { event }, requestedBy: caller.actor, now })
    const created = buildEntry(task, { kind: "task_created", actor: caller.actor, refs: { event } }, now)
    task = advance(task, created)
    const started = buildEntry(task, { kind: "run_started", actor: caller.actor }, now)
    markCounted(tx, taskId, now)
    tx.appendEntry(created)
    tx.appendEntry(started)
    tx.putTask(advance(task, started, "running"))
  })
  await counted.catch((e: unknown) => {
    if (e instanceof WorkRefused) throw e
    // Many writes at once, or the ledger could not be reached: without its record the write does not go ahead.
    console.error(`[connector-434] a ${w.noun} write could not be recorded:`, e instanceof Error ? e.name : "unknown")
    throw new WorkRefused("The CRM is busy. Try again in a minute. Nothing was written.", "busy", w.about)
  })
  /** Closes the task. A failure here never undoes the write: it is made, and the sweep closes the task. */
  const close = (to: "done" | "failed", fields: Omit<Parameters<typeof buildEntry>[1], "actor">, write?: (tx: AgentTx) => void) =>
    step(deps.db, {
      taskId,
      at: deps.now(),
      // Stop all may have cancelled it in between; what happened is still written down.
      decide: (task) => ({ fields: { ...fields, actor: caller.actor }, ...(canMove(task.state, to) ? { to } : {}), ...(write ? { write } : {}) }),
    }).then(() => true, (e: unknown) => {
      console.error(`[connector-434] a ${w.noun} write's ledger entry failed:`, taskId, e instanceof Error ? e.name : "unknown")
      return false
    })
  let out: T
  try {
    out = await w.write()
  } catch (e) {
    const refused = w.asRefusal(e)
    await close("failed", { kind: "run_finished", reasonCode: refused.code })
    throw refused
  }
  return { out, closed: await close("done", { kind: "edit_applied", refs: { record: `${w.collection}:${out.id}` }, reasonCode: w.reasonCode }, w.history?.(out, taskId)) }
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

/**
 * What my_open_tasks returns: `can_send`, and one page of the caller's open tasks and how it stands against all of them.
 * With a ref, the one task read whole (TaskDetailRow). `deferred` is always 0, since no row is deferred (lib/task-rule.ts):
 * the Chief of Staff's brief still reads the key, so it stays until the SOP stops naming it (TSK-184 part 3).
 */
export type MyOpenTasks = { can_send: boolean; read_capped?: true; deferred: 0 } & Omit<OpenTaskPage, "tasks"> & { tasks: (OpenTaskRow | TaskDetailRow)[] }

/** The caller as the next-owner rules see them: the founder alone reads a private Person's name. */
export const viewerOf = (caller: WorkCaller): VisibilityViewer => ({ role: (caller.role ?? null) as VisibilityViewer["role"], founder: caller.actor === "founder" })

/**
 * my_open_tasks: the caller's own open tasks (for the founder, also his To do's Polí and security rows), a page at a time
 * (`cursor` is the last page's `next_cursor`), and `can_send`: whether their assistant may send now. Read it immediately
 * before every send; false while Stop all is on or `chief-of-staff` is off.
 *
 * Every open row is reachable and none is cut silently (founder, 2026-12-14: "Yes, if fix ships first"). The open rows
 * are read without the closed ones (TSK-188), and the caller's are picked from them; should more than TASK_READ_CAP be
 * open, that is reported as `read_capped` with a notice, rather than dropping rows as the old limits of 500 and 200 could.
 *
 * `filter` (from TASK_TOOLS_FLOOR): only the rows whose next owner matches, counted as their own list, with a cursor
 * that carries it (the coordinator's queue). A `ref` reads that one task whole, whatever its status (plan 2d).
 */
export async function listMyOpenTasks(deps: WorkDeps, caller: WorkCaller, ref?: string, cursor?: string, filter?: unknown): Promise<MyOpenTasks> {
  let f: NextOwnerFilter | null = null
  // The filter, and reading a closed task by ref, come with the floor: an SOP below it never meets them.
  // Slack has no SOP version and reads neither, so it never reads the published version here.
  const floor = (filter !== undefined && filter !== null) || !!ref
  const published = floor && caller.via !== SLACK_VIA ? await deps.publishedVersion().catch(() => null) : null
  const offered = taskToolsOffered(published)
  if (filter !== undefined && filter !== null) {
    if (!offered) throw notOffered(published)
    f = checkNextOwnerFilter(filter, deps.agentIds ? await deps.agentIds().catch(() => []) : [])
  }
  // The founder's To do also holds Polí's and the security check's rows, some with no assignee: they are his by source.
  const sources = caller.actor === "founder" ? FOUNDER_TODO_SOURCES : []
  const want = ref ? parseRef(ref)?.ref ?? null : null
  const [controls, byRef, { docs: open, capped: readCapped }] = await Promise.all([
    deps.controls(),
    // One task is read by its reference too: a closed one is not among the open rows.
    want && offered ? deps.tasksWhere("ref", want, 3) : Promise.resolve([]),
    deps.openTasks(),
  ])
  // A founder's row reaches no one else, even one assigned to them (TSK-113): Polí's and the security check's are his.
  const viewer = await rowViewerOf(deps, caller)
  const listed = open.filter((d) => maySeeTask(d.data, viewer))
  const founder = caller.actor === "founder"
  let page: OpenTaskPage
  if (ref && offered) {
    // The one-row read (any status, the whole description, the notes) comes with the 1.11.0 floor, like the tools that
    // act on it; below it a ref reads one open row exactly as before.
    // A row of his that the caller created is theirs to read here too (founder, 2026-12-15), though it is not on their list.
    const created = closerOf(caller, viewer).createdBy
    const one = [...new Map([...byRef.filter((d) => maySeeTask(d.data, viewer)), ...listed].map((d) => [d.id, d])).values()]
      .filter(({ data }) => want !== null && data.ref === want && (isListedFor(data, caller.assignee, sources) || !!created?.(data)) && (!f || matchesNextOwner(data, f)))
      .map(({ id, data }) => taskDetailRow(id, data, { founder }))
    page = { total_open: one.length, returned: one.length, left_out: 0, tasks: one }
    const closed = one.filter((t) => !isOpenTask(t.status))
    if (closed.length) page.notice = `${closed.map((t) => `${t.ref ?? t.id} is ${t.status}`).join("; ")}: not open, read here whole.`
  } else {
    page = openTaskPage(openTaskRows(listed, caller.assignee, ref || undefined, sources, { founder, filter: f }), cursor || undefined, readCapped, f)
  }
  await withOpportunityRefs(deps, page.tasks)
  const { tasks, ...counts } = page
  // The counts and any notice come before the rows, so an assistant reads them first.
  return { can_send: canSend(controls), ...(readCapped ? { read_capped: true as const } : {}), ...counts, deferred: 0, tasks }
}

/** The OPP reference of each row's linked opportunity, read once per page. A failed read leaves them null. */
async function withOpportunityRefs(deps: WorkDeps, rows: OpenTaskRow[]): Promise<void> {
  const ids = [...new Set(rows.flatMap((r) => (r.opportunity ? [r.opportunity.id] : [])))]
  if (!ids.length || !deps.opportunityRefs) return
  const refs = await deps.opportunityRefs(ids).catch(() => ({} as Record<string, string>))
  for (const r of rows) if (r.opportunity) r.opportunity.ref = refs[r.opportunity.id] ?? null
}

/** create_task: one task assigned to the caller. Returns its reference and id. */
export async function createConnectorTask(deps: WorkDeps, caller: WorkCaller, input: CreateTaskInput): Promise<{ ref: string; id: string }> {
  const c = checkCreate(input, caller.actor, caller.via)
  const now = await gate(deps, caller, c.skillVersion, { floor: usesTaskToolInputs(input, CREATE_TASK_TOOL_INPUTS) })
  const nextOwner = c.nextOwner !== undefined ? await nextOwnerOf(deps, caller, c.nextOwner, now, c.assistant) : null
  const id = deps.newId()
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Counted once more, and the item looked for, inside the transaction that writes: of two calls at once, the second
    // finds the first's ledger task and its row. A read that fails here fails the transaction, so nothing is written.
    await countHour(deps, caller, tx, now)
    if (c.sourceKeyHash) {
      const open = (await deps.tasksWhere("connector.source_key", c.sourceKeyHash, TASK_READ_CAP)).filter(({ data }) => isOpenTask(data.status))
      if (open.length) {
        const ref = typeof open[0].data.ref === "string" ? open[0].data.ref : open[0].id
        throw new WorkRefused(`An open task already covers this item: ${ref}. Nothing was written.`, "duplicate")
      }
    }
    const counter = await tx.getDoc(REF_COUNTER_COLLECTION, refCounterDocId("TSK"))
    const n = nextNumberFrom("TSK", counter)
    const ref = formatRef("TSK", n)
    const { task, entries } = ledgerTask(`connector-${id}`, CREATE_OBJECTIVE, "create-task", record, caller, now, { kind: "edit_applied", actor: caller.actor, refs: { record }, reasonCode: "task-created" })
    tx.createDoc(CRM_TASKS, id, connectorTaskRecord(c, caller, ref, now, nextOwner))
    tx.mergeDoc(REF_COUNTER_COLLECTION, refCounterDocId("TSK"), { next: n + 1, updated_at: now })
    markCounted(tx, task.id, now)
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ref, id }
  })
}

/** save_draft: a reply draft on one of the caller's own open tasks. Returns the task's reference and the draft's hash. */
export async function saveConnectorDraft(deps: WorkDeps, caller: WorkCaller, input: SaveDraftInput): Promise<{ ref: string; saved: true; hash: string }> {
  const d = checkDraft(input)
  const now = await gate(deps, caller, d.skillVersion, { floor: usesTaskToolInputs(input, ["assistant"]) })
  // The founder's sign-off and no wrapped links (lib/connector-434/draft-rules.ts): a draft that breaks either is refused.
  const problem = draftRuleProblem(d.body, isFounder(caller))
  if (problem) throw new WorkRefused(problem, "draft-rules")
  const viewer = await rowViewerOf(deps, caller)
  const found = await deps.tasksWhere("ref", d.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${d.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const refused = draftRefusal(shown(found[0]?.data, viewer), caller.assignee)
  if (refused) throw refused
  const id = found[0].id
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Counted, and the task read, again inside the transaction: it may have been closed or reassigned since.
    await countHour(deps, caller, tx, now)
    const current = shown(await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id), viewer)
    const again = draftRefusal(current, caller.assignee)
    if (again) throw again
    const draft = replyDraftRecord(d, caller.actor, current?.reply_draft, now)
    const { task, entries } = ledgerTask(`connector-draft-${id}-${draft.hash.slice(0, 12)}-${Date.parse(now)}`, DRAFT_OBJECTIVE, "save-draft", record, caller, now, { kind: "draft_queued", actor: caller.actor, refs: { record }, hashes: { draft: draft.hash } })
    tx.mergeDoc(CRM_TASKS, id, { reply_draft: draft }, { touchUpdatedAt: true })
    markCounted(tx, task.id, now)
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
  const now = await gate(deps, caller, c.skillVersion, { floor: usesTaskToolInputs(input, ["assistant"]) })
  // The mail has gone: a rule it broke is recorded, not refused.
  const flags = draftFlags(c.text, isFounder(caller))
  const viewer = await rowViewerOf(deps, caller)
  const found = await deps.tasksWhere("ref", c.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const first = sentRefusal(shown(found[0]?.data, viewer), caller.assignee, c.messageId)
  if (first instanceof WorkRefused) throw first
  const id = found[0].id
  // The message first: write-once by its Gmail id, so a retry after a failed step below stores nothing twice.
  const recorded = await deps.recordMessage(assistantReplyMessage({ from: caller.email, to: c.to, cc: c.cc, subject: c.subject, text: c.text, messageId: c.messageId, at: c.sentAt, sentBy: caller.actor }))
  if (!recorded.recorded) throw new WorkRefused("The email was sent but could not be stored on the CRM. Nothing else changed; call log_sent_email again.", "record-failed")
  if (first === "repeat") return { ref: c.ref, recorded: true, activity: recorded.id, completed: false, repeat: true, flags }
  const record = `${CRM_TASKS}:${id}`
  const taskId = `connector-sent-${id}-${messageKey(c.messageId).slice(0, 16)}`
  return deps.db.run(async (tx) => {
    // Not counted again here: the mail has gone and is stored by now. A refusal, or the wait for the one document every
    // counted write shares, would leave its task open and the ledger without the send.
    const current = shown(await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id), viewer)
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

/**
 * Who is calling, for the founder's rows (TSK-113; lib/founder-rows.ts): the founder sees them all; anyone else is read
 * with his keys. Fails closed: when his rows cannot be told apart, nothing is read or written.
 */
async function rowViewerOf(deps: WorkDeps, caller: WorkCaller): Promise<TaskViewer> {
  if (caller.actor === "founder") return { founder: true }
  const unavailable = () => new WorkRefused("Tasks cannot be read right now: the founder's rows could not be told apart. Nothing was read or written; try again.", "unavailable")
  if (!deps.founderRowKeys) throw unavailable()
  try {
    return { founder: false, name: caller.assignee, email: caller.email, keys: await deps.founderRowKeys() }
  } catch {
    throw unavailable()
  }
}

/** A founder's row is not there for anyone but its creator and his named next owner: it reads as no task, so says nothing. */
const shown = (row: Record<string, unknown> | null | undefined, viewer: TaskViewer) => (row && maySeeTask(row, viewer) ? row : null)

/**
 * Who is closing, for closeRefusal. The founder's To do rows with no assignee are his own. A row of his that the caller
 * created is theirs too (founder, 2026-12-15; lib/founder-rows.ts isRowCreator): they close, note and update it. A
 * teammate in Slack is held to their own tasks, and closes none that is on his list (`ownOnly`, TSK-40).
 */
const closerOf = (caller: WorkCaller, viewer?: TaskViewer): Closer => ({
  assignee: caller.assignee,
  admin: !!caller.admin,
  founderSources: caller.actor === "founder" ? FOUNDER_TODO_SOURCES : [],
  ownOnly: caller.via === SLACK_VIA && caller.actor !== "founder",
  ...(viewer && !viewer.founder
    ? { createdBy: (task: Record<string, unknown>) => createdHisRow(task, viewer), onFounderList: (task: Record<string, unknown>) => isFounderRow(task, viewer.keys) }
    : {}),
})

/** The rows a reference may mean to the caller: a teammate in Slack is never told that another row carries it too. */
const rowsMeant = (found: { id: string; data: Record<string, unknown> }[], who: Closer, refusal: (row: Record<string, unknown>) => WorkRefused | null) =>
  who.ownOnly ? found.filter((d) => refusal(d.data)?.code !== "not-found") : found

/**
 * close_task: complete one task with a note. The caller's own task; an admin's, anyone's. The note is kept on the task as
 * the closer's comment, the task records who closed it, and the ledger records it. Returns the reference.
 */
export async function closeConnectorTask(deps: WorkDeps, caller: WorkCaller, input: CloseTaskInput): Promise<{ ref: string; closed: true; for_other: boolean }> {
  const c = checkClose(input, caller.via)
  const now = await gate(deps, caller, c.skillVersion, { floor: usesTaskToolInputs(input, ["assistant"]) })
  const viewer = await rowViewerOf(deps, caller)
  const who = closerOf(caller, viewer)
  const found = rowsMeant(await deps.tasksWhere("ref", c.ref, 2), who, (row) => closeRefusal(shown(row, viewer), who))
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const refused = closeRefusal(shown(found[0]?.data, viewer), who)
  if (refused) throw refused
  const id = found[0].id
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Counted, and the task read, again inside the transaction: it may have been closed or reassigned since.
    await countHour(deps, caller, tx, now)
    const current = shown(await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id), viewer)
    const again = closeRefusal(current, who)
    if (again) throw again
    const forOther = !isOwnTask(current!, who)
    const { task, entries } = ledgerTask(`connector-close-${id}-${Date.parse(now)}`, CLOSE_OBJECTIVE, "close-task", record, caller, now, {
      kind: "edit_applied", actor: caller.actor, refs: { record }, reasonCode: forOther ? "task-closed-for-other" : "task-closed", hashes: { input: c.hash },
    })
    const comments = Array.isArray(current!.comments) ? current!.comments : []
    const closed: ClosedMark = { at: now, by: caller.actor, for_other: forOther, note_hash: c.hash, ...provenance(c.skillVersion), ...(c.assistant ? { assistant: c.assistant } : {}) }
    tx.mergeDoc(CRM_TASKS, id, {
      status: "completed",
      completed_date: now,
      closed,
      comments: [...comments, closeComment(c, { name: caller.assignee, email: caller.email }, `close-${Date.parse(now)}`, now)],
    }, { touchUpdatedAt: true })
    markCounted(tx, task.id, now)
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
  const now = await gate(deps, caller, c.skillVersion, { floor: usesTaskToolInputs(input, ["assistant"]) })
  const viewer = await rowViewerOf(deps, caller)
  const who = closerOf(caller, viewer)
  const found = rowsMeant(await deps.tasksWhere("ref", c.ref, 2), who, (row) => noteRefusal(shown(row, viewer), who))
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const refused = noteRefusal(shown(found[0]?.data, viewer), who)
  if (refused) throw refused
  const id = found[0].id
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Counted, and the task read, again inside the transaction: it may have been closed or reassigned since.
    await countHour(deps, caller, tx, now)
    const current = shown(await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id), viewer)
    const again = noteRefusal(current, who)
    if (again) throw again
    const { task, entries } = ledgerTask(`connector-note-${id}-${c.hash.slice(0, 12)}-${Date.parse(now)}`, NOTE_OBJECTIVE, "add-note", record, caller, now, {
      kind: "edit_applied", actor: caller.actor, refs: { record }, reasonCode: "task-noted", hashes: { input: c.hash },
    })
    const comments = Array.isArray(current!.comments) ? current!.comments : []
    tx.mergeDoc(CRM_TASKS, id, { comments: [...comments, noteComment(c, { name: caller.assignee, email: caller.email }, `note-${Date.parse(now)}`, now)] }, { touchUpdatedAt: true })
    markCounted(tx, task.id, now)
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
  const now = await gate(deps, caller, c.skillVersion, { floor: usesTaskToolInputs(input, ["assistant"]) })
  const flags = draftFlags(c.text, isFounder(caller))
  const recorded = await deps.recordMessage(assistantReplyMessage({ from: caller.email, to: c.to, cc: c.cc, subject: c.subject, text: c.text, messageId: c.messageId, at: c.sentAt, sentBy: caller.actor }))
  if (!recorded.recorded) throw new WorkRefused("The email was sent but could not be stored on the CRM. Nothing changed; call log_email again.", "record-failed")
  const activity = `crm_activities:${recorded.id}`
  const taskId = `connector-logged-${messageKey(c.messageId).slice(0, 24)}`
  return deps.db.run(async (tx) => {
    // Not counted again here, as in logSentEmail.
    if (await tx.getTask(taskId)) return { recorded: true as const, activity: recorded.id, repeat: true, flags }
    const reasonCode = flagReason(flags)
    const { task, entries } = ledgerTask(taskId, LOGGED_OBJECTIVE, "log-email", activity, caller, now, { kind: "sent", actor: caller.actor, refs: { record: activity, activity: recorded.id }, hashes: { sent: c.hash }, ...(reasonCode ? { reasonCode } : {}) })
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { recorded: true as const, activity: recorded.id, repeat: false, flags }
  })
}

// ── The task tools (To do hand-off fix; the founder's "Approve", 2026-12-14) ─────────────────────────────────────

/** The task, contact and deal tools are not offered in Slack (plan 2b): a Slack caller is refused before anything is read. */
export function notInSlack(caller: WorkCaller): void {
  if (caller.via === SLACK_VIA) throw new WorkRefused("That tool is not offered in Slack. Nothing was written.", "not-in-slack")
}

/** The client a stamp may name: the one the token proves, when it is a known one. */
const clientOf = (caller: WorkCaller) => ((NEXT_OWNER_CLIENTS as readonly string[]).includes(caller.client ?? "") ? caller.client : undefined)

/**
 * A caller's next_owner, checked (lib/next-owner.ts: an agent is a catalog skill or a reserved id; a person is never a
 * teammate; a linked Person must be one the caller may see) and stamped with who set it: the ledger actor, the assistant
 * it claims and the client the token proves. Null: the owner acts next (no field).
 */
async function nextOwnerOf(deps: WorkDeps, caller: WorkCaller, raw: unknown, now: string, assistant?: string): Promise<NextOwner | null> {
  // null is the owner, as { kind: "owner" } is.
  if (raw === null) return null
  let rules: NextOwnerRules
  try {
    if (!deps.nextOwnerRules) throw new Error("no rules")
    rules = await deps.nextOwnerRules()
  } catch {
    throw new WorkRefused("The skill catalog or the roster could not be read, so next_owner cannot be checked. Nothing was written.", "next-owner-unavailable")
  }
  try {
    const input = checkNextOwnerInput(raw, rules)
    if (!input) return null
    let personPrivate = false
    if (input.person_id) {
      if (!deps.personPrivate) throw new NextOwnerRefused("next_owner.person_id names no People record you can see")
      personPrivate = await deps.personPrivate(input.person_id, viewerOf(caller))
    }
    return stampNextOwner(input, { actor: caller.actor, at: now, assistant, client: clientOf(caller), personPrivate })
  } catch (e) {
    if (e instanceof NextOwnerRefused) throw new WorkRefused(`${e.message}. Nothing was written.`, "bad-next-owner")
    throw e
  }
}

/** An edit refused by lib/ask/edits.ts, in the connector's words and codes. */
function asWorkRefused(e: AskRefused): WorkRefused {
  const m = e.message
  // A security-check row's refusal keeps its own code wherever it is decided (TSK-115).
  const code = /security-check row/.test(m) ? "security-row" : e.status === 403 ? "not-yours" : e.status === 404 ? "not-found" : e.status === 409
    ? /already has/.test(m) ? "unchanged" : /Too late/.test(m) ? "too-late" : /already undone/.test(m) ? "already-undone" : /changed since/.test(m) ? "changed-since" : "conflict"
    : "bad-input"
  const after = code === "too-late" ? " After the window, put the value back with update_task: each change's before is in its result." : ""
  return new WorkRefused(`${m}${after} Nothing was written.`, code)
}

/** One change as the caller may see it: a private Person in a next_owner is named only to the founder. */
const changeFor = (c: Change, founder: boolean) => {
  const view = (v: unknown) => (c.field === "next_owner" && v && typeof v === "object" ? nextOwnerForViewer(v as NextOwner, { founder }) ?? null : v ?? null)
  return { field: c.field, before: view(c.before), after: view(c.after) }
}

export interface EditResult {
  ref: string
  /** Pass to undo_task_edit within two minutes to put it back. */
  edit_id: string
  undo_until: string
  /** Each changed field, before and after. After the window, update_task puts a before back as a new change. */
  changes: { field: string; before: unknown; after: unknown }[]
}

const noSuchOpportunity = (ref: string) => new WorkRefused(`No opportunity has the reference ${ref}. Nothing was written.`, "not-an-opportunity")

/**
 * update_task: change the caller's own task through the allow-list (lib/connector-434/work.ts checkUpdate). One
 * transaction: the task's changed fields, any note as the caller's comment, the `record_edit` Activity with each field
 * before and after, its `save` triage, and the edit's own ledger task. Every rule is read again inside it.
 */
export async function updateConnectorTask(deps: WorkDeps, caller: WorkCaller, input: UpdateTaskInput): Promise<EditResult & { reopened: boolean; noted: boolean }> {
  notInSlack(caller)
  const c = checkUpdate(input, deps.now())
  const now = await gate(deps, caller, c.skillVersion, { floor: true })
  const viewer = await rowViewerOf(deps, caller)
  const found = await deps.tasksWhere("ref", c.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const who = closerOf(caller, viewer)
  const first = updateRefusal(shown(found[0]?.data, viewer), c, who)
  if (first) throw first
  const id = found[0].id
  // Checked and stamped before the transaction: the catalog, the roster and the Person are read once, here.
  const nextOwner = c.next_owner !== undefined ? await nextOwnerOf(deps, caller, c.next_owner, now, c.assistant) : undefined
  let opportunityId: string | null | undefined
  if (c.opportunity === "") opportunityId = null
  else if (c.opportunity) {
    const opp = deps.opportunityByRef ? await deps.opportunityByRef(c.opportunity) : null
    if (!opp) throw noSuchOpportunity(c.opportunity)
    opportunityId = opp.id
  }
  const ledgerId = connectorEditTaskId(id, "edit", Date.parse(now))
  const activityId = editActivityId(ledgerId, 1)
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    // Counted, and the task read, again inside the transaction: it may have been closed, reassigned or rewritten since.
    await countHour(deps, caller, tx, now)
    const current = shown(await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id), viewer)
    const opp = opportunityId ? await tx.getDoc<Record<string, unknown>>(CRM_COLLECTIONS.CLIENT_RECORDS, opportunityId) : null
    if (await tx.getTask(ledgerId)) throw new WorkRefused("That task was changed this same moment. Read it again. Nothing was written.", "conflict")
    const again = updateRefusal(current, c, who)
    if (again) throw again
    // A deal that is not the caller's reads as a reference nobody has (lib/deal-owners.ts, TSK-179).
    if (opportunityId && opp && !maySeeDeal(dealViewerAt(caller.email, caller.actor === "founder"), opp)) throw noSuchOpportunity(c.opportunity!)
    // The opportunity link names a record that is an opportunity (Ask's resolveRef checks the same; review M4).
    if (opportunityId && opp?.is_opportunity !== true) throw new WorkRefused(`${c.opportunity} is not an opportunity. Nothing was written.`, "not-an-opportunity")
    // A description is replaced only by a caller who read the text stored now (review M8).
    if (c.description !== undefined && c.descriptionHash !== descriptionHashOf(current!)) {
      throw new WorkRefused("The description changed since you read it, or description_hash is not the one my_open_tasks returned with ref. Read the task again with ref and give its description_hash. Nothing was written.", "stale-description")
    }
    const patch: TaskPatch = {
      ...(c.due_date !== undefined ? { due_date: c.due_date } : {}),
      ...(c.status !== undefined ? { status: c.status } : {}),
      ...(c.priority !== undefined ? { priority: c.priority } : {}),
      ...(c.title !== undefined ? { title: c.title } : {}),
      ...(c.description !== undefined ? { description: c.description } : {}),
      ...(c.web_links !== undefined ? { web_links: c.web_links } : {}),
      ...(c.brand !== undefined ? { brand: c.brand } : {}),
      // Linking an opportunity clears a client link, as the drawer's "Link to" does; "" removes the opportunity only.
      ...(opportunityId !== undefined ? { opportunity_id: opportunityId, ...(opportunityId ? { client_id: null, client_name: null } : {}) } : {}),
      // The same next owner given again keeps its stamp: who set it, and when, is not changed by a repeat.
      ...(nextOwner !== undefined && !sameNextOwner(nextOwner, normalizeNextOwner(current!.next_owner)) ? { next_owner: nextOwner } : {}),
    }
    if (!Object.keys(patch).length) throw new WorkRefused("The task already has those values. Nothing was written.", "unchanged")
    let plan: TaskEditPlan
    try {
      plan = planTaskEdit(id, current, patch, { fields: CONNECTOR_TASK_FIELDS, now, mayEdit: (cur) => isOwnTask(cur, who), notAllowed: "That task is not yours: update_task changes only your own tasks." })
    } catch (e) {
      if (e instanceof AskRefused) throw asWorkRefused(e)
      throw e
    }
    const reopened = current!.status === "completed"
    const reason = reopened ? "task-reopened" : "task-edit"
    // Only what changed is written, so a field the call repeated is never touched.
    const write: Record<string, unknown> = Object.fromEntries(plan.changes.map((x) => [x.field, x.after]))
    const noteId = c.note ? `${ledgerId}-note` : undefined
    if (c.note) {
      const what = reopened ? "reopened" : "progress"
      write.comments = [...(Array.isArray(current!.comments) ? current!.comments : []), updateNoteComment(c.note, what, { name: caller.assignee, email: caller.email }, noteId!, now, c.assistant)]
    }
    const { task, entries } = ledgerTask(ledgerId, UPDATE_OBJECTIVE, "update-task", record, caller, now, {
      kind: "edit_applied", actor: caller.actor, refs: { activity: activityId, record }, hashes: { input: contentHash(plan.changes) }, reasonCode: reason,
    })
    tx.mergeDoc(CRM_TASKS, id, write, { touchUpdatedAt: true })
    tx.createDoc(CRM_COLLECTIONS.ACTIVITIES, activityId, editActivity({
      title: plan.title, changes: plan.changes, by: caller.email, at: now, taskId: id, turnTaskId: ledgerId,
      summary: `Task edited from the connector: ${plan.changes.map((x) => x.field).join(", ")}`,
      connector: { by: caller.actor, ...provenance(c.skillVersion), assistant: c.assistant, ...(clientOf(caller) ? { client: clientOf(caller) } : {}), reason, ...(noteId ? { note: noteId } : {}) },
      visibility: editVisibility(plan.changes),
    }))
    tx.createDoc(CRM_COLLECTIONS.ACTIVITY_TRIAGE, activityId, { decision: "save", by: caller.email, at: now, activity_id: activityId })
    markCounted(tx, task.id, now)
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return {
      ref: c.ref, edit_id: activityId, undo_until: new Date(Date.parse(now) + UNDO_WINDOW_MS).toISOString(),
      changes: plan.changes.map((x) => changeFor(x, caller.actor === "founder")), reopened, noted: !!c.note,
    }
  })
}

/**
 * undo_task_edit: put back one of the connector's own edits (update_task or a hand-off), within two minutes, by its
 * maker or the founder, once, and never over a field changed since (lib/ask/edits.ts undoTaskEdit). Takes only the
 * connector's edit ids; Ask's Undo takes only Ask's (review M5). Not stopped by Stop all or Chief of Staff off; the
 * version check, the floor and the hourly limit apply.
 */
export async function undoConnectorTaskEdit(deps: WorkDeps, caller: WorkCaller, input: UndoEditInput): Promise<{ ref: string | null; undone: true; edit_id: string; fields: string[] }> {
  notInSlack(caller)
  const c = checkUndo(input, isConnectorEditId)
  const now = await gate(deps, caller, c.skillVersion, { floor: true, obeySwitch: false })
  try {
    const out = await undoTaskEdit({
      db: deps.db, activityId: c.editId, by: caller.email, byName: caller.assignee, founder: caller.actor === "founder", actor: caller.actor, now, source: "connector",
      connector: { by: caller.actor, ...provenance(c.skillVersion), assistant: c.assistant, ...(clientOf(caller) ? { client: clientOf(caller) } : {}) },
    })
    return { ref: out.ref, undone: true, edit_id: c.editId, fields: out.fields }
  } catch (e) {
    if (e instanceof AskRefused) throw asWorkRefused(e)
    throw e
  }
}

/**
 * hand_task_to_teammate: the founder alone, on his words in the same conversation, quoted exactly. One of his own open
 * rows (never a Polí or security row) goes to exactly one active member of the roster, by name, not himself; the new
 * owner acts next, so next_owner is removed. Logged with the quote and undoable for two minutes. What it proves,
 * honestly: nothing shows on the server that he typed the words; the quote is an audit record and a visible comment
 * (plan 2c).
 */
export async function handTaskToTeammate(deps: WorkDeps, caller: WorkCaller, input: HandOffInput): Promise<EditResult & { to: string }> {
  notInSlack(caller)
  if (caller.actor !== "founder") throw new WorkRefused("Only the founder hands a row to a teammate. Nothing was written.", "founder-only")
  const c = checkHandOff(input)
  const now = await gate(deps, caller, c.skillVersion, { floor: true })
  let names: string[]
  try {
    if (!deps.rosterNames) throw new Error("no roster")
    names = await deps.rosterNames()
  } catch {
    throw new WorkRefused("The roster could not be read, so the teammate cannot be checked. Nothing was written.", "roster-unavailable")
  }
  // Case and spacing ignored; the roster's own spelling is what is stored.
  const matches = [...new Set(names.filter((n) => nameKey(n) === nameKey(c.to)))]
  if (matches.length !== 1) {
    throw new WorkRefused(matches.length ? `More than one active teammate is named ${c.to}. Nothing was written; tell the founder.` : `No active teammate is named ${c.to}. Give their name as the roster has it. Nothing was written.`, matches.length ? "ambiguous" : "not-on-roster")
  }
  const to = matches[0]
  if (nameKey(to) === nameKey(caller.assignee)) throw new WorkRefused("That is the founder himself: the row is already his. Nothing was written.", "self")
  const found = await deps.tasksWhere("ref", c.ref, 2)
  if (found.length > 1) throw new WorkRefused(`Two tasks carry ${c.ref}. Nothing was written; tell the founder.`, "ambiguous")
  const who = closerOf(caller)
  const first = handRefusal(found[0]?.data ?? null, who)
  if (first) throw first
  const id = found[0].id
  const ledgerId = connectorEditTaskId(id, "hand", Date.parse(now))
  const activityId = editActivityId(ledgerId, 1)
  const record = `${CRM_TASKS}:${id}`
  return deps.db.run(async (tx) => {
    await countHour(deps, caller, tx, now)
    const current = await tx.getDoc<Record<string, unknown>>(CRM_TASKS, id)
    if (await tx.getTask(ledgerId)) throw new WorkRefused("That task was changed this same moment. Read it again. Nothing was written.", "conflict")
    const again = handRefusal(current, who)
    if (again) throw again
    let plan: TaskEditPlan
    try {
      plan = planTaskEdit(id, current, { assigned_to: to, next_owner: null }, { fields: HAND_TASK_FIELDS, now, mayEdit: (cur) => isOwnTask(cur, who), notAllowed: "That task is not yours to hand on." })
    } catch (e) {
      if (e instanceof AskRefused) throw asWorkRefused(e)
      throw e
    }
    const write: Record<string, unknown> = Object.fromEntries(plan.changes.map((x) => [x.field, x.after]))
    const noteId = `${ledgerId}-note`
    write.comments = [...(Array.isArray(current!.comments) ? current!.comments : []), handComment(to, c.approval, { name: caller.assignee, email: caller.email }, noteId, now, c.assistant)]
    const { task, entries } = ledgerTask(ledgerId, HAND_OBJECTIVE, "hand-task", record, caller, now, {
      kind: "edit_applied", actor: caller.actor, refs: { activity: activityId, record }, hashes: { input: contentHash(plan.changes) }, reasonCode: "task-handed",
    })
    tx.mergeDoc(CRM_TASKS, id, write, { touchUpdatedAt: true })
    tx.createDoc(CRM_COLLECTIONS.ACTIVITIES, activityId, editActivity({
      title: plan.title, changes: plan.changes, by: caller.email, at: now, taskId: id, turnTaskId: ledgerId,
      summary: `Task handed to ${to} from the connector, on the founder's quoted approval`,
      connector: { by: caller.actor, ...provenance(c.skillVersion), assistant: c.assistant, ...(clientOf(caller) ? { client: clientOf(caller) } : {}), reason: "task-handed", note: noteId, founder_approval: c.approval },
      visibility: editVisibility(plan.changes),
    }))
    tx.createDoc(CRM_COLLECTIONS.ACTIVITY_TRIAGE, activityId, { decision: "save", by: caller.email, at: now, activity_id: activityId })
    markCounted(tx, task.id, now)
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ref: c.ref, to, edit_id: activityId, undo_until: new Date(Date.parse(now) + UNDO_WINDOW_MS).toISOString(), changes: plan.changes.map((x) => changeFor(x, true)) }
  })
}

/** The live store and switch. `publishedVersion` is the connector's served Chief of Staff version (app/api/434/mcp/route.ts). */
export async function liveWorkDeps(publishedVersion: () => Promise<string | null>): Promise<WorkDeps> {
  const [{ getDb }, { firestoreAgentDb }, { readAgentControls }, { AGENT_TASKS_COLLECTION }, { recordMessage }, nextOwnerServer, { readCatalog }, { agentIdsFrom }] = await Promise.all([
    import("../firebase-admin"), import("../agent/ledger-server"), import("../agent/controls"), import("../agent/ledger"), import("../core-model/messages-server"),
    import("../next-owner-server"), import("./dispatch"), import("../next-owner"),
  ])
  const db = getDb()
  const clients = db.collection(CRM_COLLECTIONS.CLIENT_RECORDS)
  return {
    db: firestoreAgentDb(),
    now: () => new Date().toISOString(),
    newId: () => db.collection(CRM_TASKS).doc().id,
    controls: () => readAgentControls(),
    recentTasks: async (since) => (await db.collection(AGENT_TASKS_COLLECTION).where("createdAt", ">=", since).limit(1000).get()).docs.map((x) => x.data()),
    tasksWhere: async (field, value, limit) => (await db.collection(CRM_TASKS).where(field, "==", value).limit(limit).get()).docs.map((x) => ({ id: x.id, data: x.data() })),
    openTasks: async () => (await import("../agent/poli-server")).readOpenDocs(),
    recordMessage: (m) => recordMessage(m),
    publishedVersion,
    agentIds: async () => agentIdsFrom(await readCatalog()),
    nextOwnerRules: () => nextOwnerServer.readNextOwnerRules(),
    personPrivate: (personId, viewer) => nextOwnerServer.linkedPersonPrivate(personId, viewer),
    // The record an OPP reference names; whether it is an opportunity is read again in the transaction.
    opportunityByRef: async (ref) => {
      const doc = (await clients.where("ref", "==", ref).limit(1).get()).docs[0]
      return doc ? { id: doc.id } : null
    },
    opportunityRefs: async (ids) => {
      const snaps = await db.getAll(...ids.slice(0, 100).map((id) => clients.doc(id)))
      return Object.fromEntries(snaps.flatMap((x) => (x.exists && typeof x.data()?.ref === "string" ? [[x.id, x.data()!.ref as string]] : [])))
    },
    rosterNames: () => nextOwnerServer.readActiveRosterNames(),
    founderRowKeys: async () => (await import("../founder-rows-server")).readFounderRowKeys(),
  }
}

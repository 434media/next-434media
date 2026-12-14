/**
 * The 434 connector's working tools (434 build sequence V1 item 4, Polí slice 2; plan 2026-11-19, decisions 1, 3 and 8;
 * slice-2 plan approved by the founder 2026-11-30, "approve"). The person's own assistant (Claude or ChatGPT, on its
 * subscription) runs the Chief of Staff true-up and reply drafts, and writes back through these:
 *
 *  - `my_open_tasks`: the caller's own open CRM tasks, so the true-up never raises a second task for a record that has
 *    one, and "respond to TSK-142" can find its task;
 *  - `create_task`: one CRM task assigned to the caller, `source: "connector"`, with its short reference;
 *  - `save_draft`: a reply draft saved on one of the caller's own open tasks, with the Gmail thread link when there is
 *    one. To do shows it in full, with Open in Gmail and Copy;
 *  - `log_sent_email`: after the person's assistant sends a reply from their own Gmail on their instruction, the email is
 *    stored in full on the CRM (one message record linked to the Person), the task is completed, and the ledger records
 *    it. The site holds no Gmail credential and never sends: the assistant's own Gmail connector does, as the person.
 *
 * The founder's rule (2026-11-30, "approve"): his instruction is the approval. Exams and approvals gate only what Polí
 * does unattended. Stop all cannot reach a send made in the person's assistant, so `my_open_tasks` returns `can_send`,
 * false while Stop all is on or `chief-of-staff` is off, and the skill reads it immediately before every send. No tool
 * here posts or touches money.
 *
 * Who sees them: the owner, and anyone holding `skill:chief-of-staff` (lib/connector-434/permissions.ts).
 * The switch: refused while Stop all is on or `chief-of-staff` is `off` in `agent_controls`; they work in `proof` and
 * `draft`, because each call is the person's own direct action, not Polí's background pass (Chief of Staff SOP §6).
 * Each person makes at most WRITES_PER_HOUR writes an hour, counted from their ledger tasks.
 *
 * Data class (Security Policy §7.1, "Assistant vendor"): what leaves is only the requester's own task results: their
 * own tasks, and the ids, references and hashes of what they wrote.
 *
 * Every write is an `agent_task` with ledger entries, committed with the CRM write (lib/connector-434/work-server.ts).
 *
 * Pure.
 */
import { createHash } from "node:crypto"
import { parseRef } from "../record-refs"
import { POLI_SKILL, CONNECTOR_SOURCE, POLI_SOURCE, SCOUT_SOURCE, SECURITY_SOURCE } from "../agent/poli"
import { BRANDS } from "../../components/crm/types"

/** The skill whose grant offers the working tools. */
export const WORK_SKILL = POLI_SKILL
/** The plan's per-person write limit, an hour. */
export const WRITES_PER_HOUR = 60
export const HOUR_MS = 60 * 60 * 1000
/** The objectives the connector's ledger tasks carry; the rate limit counts these. */
export const CREATE_OBJECTIVE = "connector-create-task"
export const DRAFT_OBJECTIVE = "connector-save-draft"
export const SENT_OBJECTIVE = "connector-log-sent"
export const CLOSE_OBJECTIVE = "connector-close-task"
export const LOGGED_OBJECTIVE = "connector-log-email"
export const NOTE_OBJECTIVE = "connector-add-note"
export const CONNECTOR_OBJECTIVES = [CREATE_OBJECTIVE, DRAFT_OBJECTIVE, SENT_OBJECTIVE, CLOSE_OBJECTIVE, LOGGED_OBJECTIVE, NOTE_OBJECTIVE] as const

/**
 * The provenance a Slack command's write carries in place of a skill version (Polí slice 4, decision D2; founder,
 * 2026-12-05): a deterministic command from a verified Slack member, with no model. Connector SOP §5 names it as the one
 * exception to Slice A's version gate. Only a caller the Slack route built (`WorkCaller.via`) may use it; an assistant
 * passing it as `skill_version` is refused like any other non-version.
 */
export const SLACK_VIA = "slack-command"
export type Via = typeof SLACK_VIA
/**
 * The roles that may close anyone's task through the connector (founder, 2026-12-01, "yes, both": "admins (super admin,
 * full admin) can close anyone's"). Everyone else closes only their own. The role is the admin gate's, read on every call.
 */
export const CLOSE_ANY_ROLES: readonly string[] = ["crm_super_admin", "full_admin"]
/**
 * my_open_tasks answers in pages (founder, 2026-12-14: "Yes, if fix ships first"). It used to keep the first 100 rows,
 * earliest due first, and drop the rest with no sign: the week-2 Monday check missed 17. A page holds at most this many
 * rows, and at most OPEN_TASKS_PAGE_CHARS of them as JSON (always at least one), so a page with long notes stays under
 * the size an assistant takes in one result (Claude Code warns past 10,000 tokens and stops at 25,000 by default).
 */
export const OPEN_TASKS_PAGE_ROWS = 50
export const OPEN_TASKS_PAGE_CHARS = 36_000
/** The most CRM tasks one of my_open_tasks' reads takes. A read that reaches it says so (`read_capped`), never silently. */
export const TASK_READ_CAP = 2000
/** A saved draft keeps at most this many earlier versions. */
export const DRAFT_REVISIONS_KEPT = 5

export const TASK_PRIORITIES = ["low", "medium", "high", "urgent"] as const
/** The CRM's stored brand values, from their owner (components/crm/types.ts BRANDS). */
export const TASK_BRANDS: readonly string[] = BRANDS

const OPEN = (status: unknown) => status !== "completed" && status !== "deferred"
const DAY = /^\d{4}-\d{2}-\d{2}$/
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/

export class WorkRefused extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = "WorkRefused"
  }
}

const text = (v: unknown, field: string, max: number, opts: { min?: number; oneLine?: boolean } = {}): string => {
  if (typeof v !== "string") throw new WorkRefused(`${field} is text.`, "bad-input")
  const s = opts.oneLine ? v.replace(/\s+/g, " ").trim() : v.replace(/\r\n/g, "\n").trim()
  if (s.length < (opts.min ?? 1)) throw new WorkRefused(`${field} is empty.`, "bad-input")
  if (s.length > max) throw new WorkRefused(`${field} is longer than ${max} characters.`, "bad-input")
  return s
}

/**
 * The skill version the caller loaded (decision 8), as stored: `chief-of-staff@1.3.0`. Missing or malformed fails
 * closed; whether it is the published version is checked before any write (lib/connector-434/sop.ts versionRefusal).
 */
export function skillVersionOf(v: unknown, via?: Via): string {
  if (via === SLACK_VIA) return SLACK_VIA
  const s = typeof v === "string" ? v.trim().replace(new RegExp(`^${WORK_SKILL}@`), "") : ""
  if (!VERSION.test(s)) {
    throw new WorkRefused(
      `skill_version is missing or is not a version (e.g. 1.6.8). Nothing was written. Call skill_chief_of_staff, read the SOP it returns, and pass its version. If you cannot load it, write nothing: give the person only the brief, flagged "SOP not loaded".`,
      "sop-not-loaded",
    )
  }
  return `${WORK_SKILL}@${s}`
}

/** sha256 hex of a string. */
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

export interface CreateTaskInput {
  title: string
  description?: string
  due_date?: string
  priority?: string
  brand?: string
  skill_version: string
  source_key?: string
}

export interface CheckedCreate {
  title: string
  description: string
  due_date?: string
  priority: (typeof TASK_PRIORITIES)[number]
  brand?: string
  skillVersion: string
  /** sha256 of the caller's actor and the item's key, so one key in two people's hands is two keys. */
  sourceKeyHash?: string
}

/** create_task's input, checked. Throws WorkRefused. */
export function checkCreate(i: CreateTaskInput, actor: string, via?: Via): CheckedCreate {
  const out: CheckedCreate = {
    title: text(i.title, "title", 140, { min: 3, oneLine: true }),
    description: i.description === undefined || i.description === "" ? "" : text(i.description, "description", 4000),
    priority: "medium",
    skillVersion: skillVersionOf(i.skill_version, via),
  }
  if (i.due_date !== undefined && i.due_date !== "") {
    if (!DAY.test(i.due_date) || !Number.isFinite(Date.parse(i.due_date))) throw new WorkRefused("due_date is YYYY-MM-DD.", "bad-input")
    out.due_date = i.due_date
  }
  if (i.priority !== undefined && i.priority !== "") {
    if (!(TASK_PRIORITIES as readonly string[]).includes(i.priority)) throw new WorkRefused(`priority is one of ${TASK_PRIORITIES.join(", ")}.`, "bad-input")
    out.priority = i.priority as CheckedCreate["priority"]
  }
  if (i.brand !== undefined && i.brand !== "") {
    if (!TASK_BRANDS.includes(i.brand)) throw new WorkRefused(`brand is one of ${TASK_BRANDS.join(", ")}.`, "bad-input")
    out.brand = i.brand
  }
  if (i.source_key !== undefined && i.source_key !== "") out.sourceKeyHash = sha256(`${actor}\n${text(i.source_key, "source_key", 300, { oneLine: true })}`)
  return out
}

/** How a write records what it ran under: `skill_version`, or for a Slack command `via` (decision D2). */
export const provenance = (skillVersion: string): { skill_version: string } | { via: Via } =>
  skillVersion === SLACK_VIA ? { via: SLACK_VIA } : { skill_version: skillVersion }

/** The CRM task create_task writes: assigned to the caller, by the caller, marked as the connector's. */
export function connectorTaskRecord(c: CheckedCreate, who: { assignee: string; actor: string }, ref: string, now: string): Record<string, unknown> {
  return {
    ref,
    title: c.title,
    description: c.description,
    assigned_to: who.assignee,
    assigned_by: who.assignee,
    status: "not_started",
    priority: c.priority,
    ...(c.due_date ? { due_date: c.due_date } : {}),
    ...(c.brand ? { brand: c.brand } : {}),
    source: CONNECTOR_SOURCE,
    connector: { by: who.actor, ...provenance(c.skillVersion), ...(c.sourceKeyHash ? { source_key: c.sourceKeyHash } : {}) },
    created_at: now,
    updated_at: now,
  }
}

export interface SaveDraftInput {
  ref: string
  body: string
  subject?: string
  skill_version: string
  thread_url?: string
}

export interface CheckedDraft {
  ref: string
  subject: string
  body: string
  skillVersion: string
  threadUrl?: string
}

const GMAIL_LINK = /^https:\/\/mail\.google\.com\/[^\s<>"']{1,500}$/

/** A Gmail thread link, or undefined. Only a mail.google.com address is kept: it is shown as a link in the admin. */
export function threadUrlOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined
  if (typeof v !== "string" || !GMAIL_LINK.test(v.trim())) throw new WorkRefused("thread_url is the Gmail thread's https://mail.google.com/ link.", "bad-input")
  return v.trim()
}

/** save_draft's input, checked. Only a task reference (TSK-142) names the task. Throws WorkRefused. */
export function checkDraft(i: SaveDraftInput): CheckedDraft {
  const r = parseRef(i.ref, { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  return {
    ref: r.ref,
    subject: i.subject === undefined || i.subject === "" ? "" : text(i.subject, "subject", 200, { oneLine: true }),
    body: text(i.body, "body", 10000),
    skillVersion: skillVersionOf(i.skill_version),
    ...(threadUrlOf(i.thread_url) ? { threadUrl: threadUrlOf(i.thread_url) } : {}),
  }
}

export interface ReplyDraft {
  subject: string
  body: string
  skill_version: string
  thread_url?: string
  by: string
  saved_at: string
  /** sha256 of subject and body. */
  hash: string
  previous?: { subject: string; body: string; saved_at: string; hash: string }[]
}

export const draftHash = (subject: string, body: string) => sha256(`${subject}\n\n${body}`)

/** The draft as stored on the task, the one before it kept among the revisions. */
export function replyDraftRecord(d: CheckedDraft, actor: string, existing: unknown, now: string): ReplyDraft {
  const prior = existing && typeof existing === "object" ? (existing as Partial<ReplyDraft>) : null
  const previous = [
    ...(prior && typeof prior.body === "string" ? [{ subject: String(prior.subject ?? ""), body: prior.body, saved_at: String(prior.saved_at ?? ""), hash: String(prior.hash ?? "") }] : []),
    ...(Array.isArray(prior?.previous) ? prior.previous : []),
  ].slice(0, DRAFT_REVISIONS_KEPT)
  const thread = d.threadUrl ?? (prior && typeof prior.thread_url === "string" ? prior.thread_url : undefined)
  return { subject: d.subject, body: d.body, skill_version: d.skillVersion, ...(thread ? { thread_url: thread } : {}), by: actor, saved_at: now, hash: draftHash(d.subject, d.body), ...(previous.length ? { previous } : {}) }
}

/** Why a task may not take the caller's draft, or null when it may. */
export function draftRefusal(task: Record<string, unknown> | null, assignee: string): WorkRefused | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (String(task.assigned_to ?? "").trim().toLowerCase() !== assignee.trim().toLowerCase()) return new WorkRefused("That task is not assigned to you. A draft is saved only on your own task.", "not-yours")
  if (!OPEN(task.status)) return new WorkRefused("That task is closed.", "closed")
  return null
}

/** The most a note may hold (add_task_note). */
export const NOTE_MAX = 2000
/** The most of a latest note my_open_tasks returns: a whole note with its "Progress: " or "Result: " prefix. */
export const LATEST_NOTE_MAX = NOTE_MAX + 20

/**
 * A task's latest note, as my_open_tasks returns it: the newest comment on the task with any text, whether written with
 * add_task_note, Slack's `note` or the admin. A held-by or progress note lives there, not in the description, which no
 * connector tool changes (founder, 2026-12-14, "Approved"). `author` is the name the comment carries; no address leaves.
 */
export interface LatestNote {
  text: string
  author: string | null
  at: string | null
}

/**
 * The newest of a task's comments that has text: the latest `created_at`, and of comments with none (or equal ones), the
 * one stored last. Read from the task document itself, so listing tasks reads nothing more. Null when there is none.
 */
export function latestNoteOf(comments: unknown): LatestNote | null {
  if (!Array.isArray(comments)) return null
  let best: { note: LatestNote; time: number } | null = null
  for (const c of comments) {
    if (!c || typeof c !== "object") continue
    const { content, author_name, created_at } = c as Record<string, unknown>
    const text = typeof content === "string" ? content.trim() : ""
    if (!text) continue
    const parsed = typeof created_at === "string" ? Date.parse(created_at) : NaN
    const time = Number.isFinite(parsed) ? parsed : -Infinity
    if (best && time < best.time) continue
    const author = typeof author_name === "string" && author_name.trim() ? author_name.trim() : null
    best = { note: { text: text.slice(0, LATEST_NOTE_MAX), author, at: Number.isFinite(parsed) ? (created_at as string) : null }, time }
  }
  return best?.note ?? null
}

/** One of the caller's open tasks, as my_open_tasks returns it. */
export interface OpenTaskRow {
  ref: string | null
  id: string
  title: string
  description: string
  status: string
  priority: string | null
  due_date: string | null
  source: string | null
  has_draft: boolean
  /** The task's latest note, or null (added 2026-12-14; every earlier field is unchanged). */
  latest_note: LatestNote | null
}

/**
 * The founder's To do rows by source, whatever their assignee: Polí's and the security check's (lib/agent/review-server.ts
 * readPoliRows reads them by source), and the skill scout's proposals (lib/agent/scout.ts), which wait on his decision.
 * They are his, so my_open_tasks lists them for him and for no one else.
 */
export const FOUNDER_TODO_SOURCES: readonly string[] = [POLI_SOURCE, SECURITY_SOURCE, SCOUT_SOURCE]

/** A row's place in the list: dated rows first, earliest due first, then undated; then by reference, then by id. */
type RowKey = [number, string, string, string]
const rowKey = (r: OpenTaskRow): RowKey => [r.due_date ? 0 : 1, r.due_date ?? "", r.ref ?? "", r.id]
const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0)
const compareKeys = (a: RowKey, b: RowKey) => cmp(a[0], b[0]) || cmp(a[1], b[1]) || cmp(a[2], b[2]) || cmp(a[3], b[3])

/**
 * The cursor my_open_tasks hands back for the next page: the place of the last row returned, opaque to the caller (MCP
 * pagination: "an opaque cursor-based approach, instead of numbered pages"). A place, not a count, so a row closed or
 * added between pages never makes the next page skip or repeat one.
 */
export function encodeCursor(key: RowKey): string {
  return Buffer.from(JSON.stringify({ v: 1, after: key })).toString("base64url")
}

export function decodeCursor(cursor: string): RowKey {
  const bad = () => new WorkRefused("cursor is not one my_open_tasks returned. Call my_open_tasks without a cursor to start from the first page.", "bad-input")
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch {
    throw bad()
  }
  const after = (parsed as { v?: unknown; after?: unknown } | null)?.after
  if ((parsed as { v?: unknown } | null)?.v !== 1 || !Array.isArray(after) || after.length !== 4 || (after[0] !== 0 && after[0] !== 1) || !after.slice(1).every((s) => typeof s === "string")) throw bad()
  return after as RowKey
}

/** One page of my_open_tasks: the rows, and how they stand against all of the caller's open rows. */
export interface OpenTaskPage {
  /** All of the caller's open tasks (or, with a ref, those matching it). */
  total_open: number
  /** The rows this response holds. */
  returned: number
  /** Open rows this response does not hold: total_open - returned. */
  left_out: number
  /** Present only when more rows come after this page: pass it back as `cursor` (MCP pagination's nextCursor). */
  next_cursor?: string
  /** A plain sentence, present whenever left_out is not 0 or the read was capped. */
  notice?: string
  tasks: OpenTaskRow[]
}

/**
 * The page of `rows` (all of the caller's open rows, in order) that starts after `cursor`, or the first page. A page
 * stops at OPEN_TASKS_PAGE_ROWS rows or OPEN_TASKS_PAGE_CHARS of JSON, whichever comes first, and holds at least one row.
 */
export function openTaskPage(rows: OpenTaskRow[], cursor?: string, readCapped = false): OpenTaskPage {
  const after = cursor ? decodeCursor(cursor) : null
  const start = after ? rows.findIndex((r) => compareKeys(rowKey(r), after) > 0) : 0
  const from = start < 0 ? rows.length : start
  const tasks: OpenTaskRow[] = []
  let chars = 2
  for (const r of rows.slice(from)) {
    const size = JSON.stringify(r).length + 1
    if (tasks.length && (tasks.length >= OPEN_TASKS_PAGE_ROWS || chars + size > OPEN_TASKS_PAGE_CHARS)) break
    tasks.push(r)
    chars += size
  }
  const before = from, later = rows.length - from - tasks.length
  const page: OpenTaskPage = { total_open: rows.length, returned: tasks.length, left_out: rows.length - tasks.length, tasks }
  if (later > 0) page.next_cursor = encodeCursor(rowKey(tasks[tasks.length - 1]))
  const said: string[] = []
  if (page.left_out > 0) {
    const span = tasks.length ? ` (rows ${before + 1} to ${before + tasks.length}, earliest due first, undated last)` : ""
    said.push(`This response holds ${tasks.length} of your ${rows.length} open tasks${span}.`)
    said.push(later > 0
      ? `${later} more come after these: call my_open_tasks again with cursor set to next_cursor, and repeat until there is no next_cursor.`
      : "These are the last.")
    if (before > 0) said.push(`The first ${before} came on earlier pages.`)
    said.push("Read every page before writing a brief or saying what is open.")
  }
  if (readCapped) said.push(`The CRM read stopped at ${TASK_READ_CAP} tasks, so open tasks may be missing from every page: say so to the person, and tell the founder.`)
  if (said.length) page.notice = said.join(" ")
  return page
}

/**
 * The caller's open tasks, all of them, earliest due first and undated last: rows assigned to them, and for the founder
 * (`founderSources`) also the rows whose source makes them his. A `ref` narrows to one. Each row once. Paged by
 * openTaskPage; nothing is cut here.
 */
export function openTaskRows(docs: { id: string; data: Record<string, unknown> }[], assignee: string, ref?: string, founderSources: readonly string[] = []): OpenTaskRow[] {
  const want = ref ? parseRef(ref)?.ref ?? "\u0000" : null
  const a = assignee.trim().toLowerCase()
  const s = (v: unknown) => (typeof v === "string" ? v : null)
  const mine = (data: Record<string, unknown>) => String(data.assigned_to ?? "").trim().toLowerCase() === a || founderSources.includes(String(data.source ?? ""))
  return [...new Map(docs.map((d) => [d.id, d])).values()]
    .filter(({ data }) => mine(data) && OPEN(data.status))
    .filter(({ data }) => !want || data.ref === want)
    .map(({ id, data }): OpenTaskRow => ({
      ref: s(data.ref),
      id,
      title: s(data.title) ?? "",
      description: (s(data.description) ?? "").slice(0, 1000),
      status: s(data.status) ?? "not_started",
      priority: s(data.priority),
      due_date: s(data.due_date),
      source: s(data.source),
      has_draft: !!(data.reply_draft && typeof data.reply_draft === "object"),
      latest_note: latestNoteOf(data.comments),
    }))
    .sort((x, y) => compareKeys(rowKey(x), rowKey(y)))
}

/** How many connector writes this actor made in the hour before `now`, from their ledger tasks. */
export function writesInLastHour(tasks: { requestedBy?: unknown; objective?: unknown; createdAt?: unknown }[], actor: string, now: string): number {
  const since = Date.parse(now) - HOUR_MS
  return tasks.filter((t) => t.requestedBy === actor && (CONNECTOR_OBJECTIVES as readonly string[]).includes(String(t.objective)) && Date.parse(String(t.createdAt)) >= since).length
}

/** Whether the switch lets a working tool run: not while Stop all is on, and not while the skill is `off`. */
export function workAllowed(c: { stopped: boolean; skills: Record<string, string> }): WorkRefused | null {
  if (c.stopped) return new WorkRefused("The agents are stopped (Stop all on the Agents page). Nothing was written.", "stopped")
  if ((c.skills[WORK_SKILL] ?? "off") === "off") return new WorkRefused("Chief of Staff is off on the Agents page. Nothing was written.", "skill-off")
  return null
}

// ── log_sent_email ───────────────────────────────────────────────────────────────────────────────────────────────

export interface LogSentInput {
  ref: string
  to: string[]
  cc?: string[]
  subject: string
  text: string
  sent_at: string
  gmail_message_id: string
  thread_url?: string
  skill_version: string
}

export interface CheckedSent {
  ref: string
  to: string[]
  cc: string[]
  subject: string
  text: string
  sentAt: string
  messageId: string
  threadUrl?: string
  skillVersion: string
  /** sha256 of subject and text, the ledger's `hashes.sent`. */
  hash: string
}

const ADDRESS = /^[^\s@<>(),;:"]{1,64}@[^\s@<>(),;:"]{1,190}\.[A-Za-z]{2,24}$/
const MESSAGE_ID = /^[A-Za-z0-9<>@._+=-]{6,300}$/

function addressList(v: unknown, field: string, min: number): string[] {
  if (v === undefined && min === 0) return []
  if (!Array.isArray(v)) throw new WorkRefused(`${field} is a list of addresses.`, "bad-input")
  const out = v.map((a) => (typeof a === "string" ? a.trim().toLowerCase() : ""))
  if (out.length < min || out.length > 20) throw new WorkRefused(`${field} holds ${min} to 20 addresses.`, "bad-input")
  for (const a of out) if (!ADDRESS.test(a)) throw new WorkRefused(`${field}: "${a.slice(0, 80)}" is not an email address.`, "bad-input")
  return [...new Set(out)]
}

/** log_sent_email's input, checked. The time must be real and not ahead of now by more than ten minutes. */
export function checkSent(i: LogSentInput, now: string): CheckedSent {
  const r = parseRef(i.ref, { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  const subject = typeof i.subject === "string" ? i.subject.replace(/\s+/g, " ").trim().slice(0, 300) : ""
  const body = text(i.text, "text", 100000)
  const at = Date.parse(String(i.sent_at))
  if (!Number.isFinite(at) || at > Date.parse(now) + 10 * 60 * 1000) throw new WorkRefused("sent_at is the time Gmail sent it, as an ISO time.", "bad-input")
  const messageId = typeof i.gmail_message_id === "string" ? i.gmail_message_id.trim() : ""
  if (!MESSAGE_ID.test(messageId)) throw new WorkRefused("gmail_message_id is the sent message's id from Gmail.", "bad-input")
  const threadUrl = threadUrlOf(i.thread_url)
  return {
    ref: r.ref,
    to: addressList(i.to, "to", 1),
    cc: addressList(i.cc, "cc", 0),
    subject,
    text: body,
    sentAt: new Date(at).toISOString(),
    messageId,
    ...(threadUrl ? { threadUrl } : {}),
    skillVersion: skillVersionOf(i.skill_version),
    hash: draftHash(subject, body),
  }
}

/** What the task records once its reply is sent: no body (the message record holds it), only where to find it. */
export interface SentMark {
  at: string
  by: string
  activity: string
  to: string[]
  subject: string
  hash: string
  message_key: string
  skill_version: string
  thread_url?: string
}

/** The message's key on the task: a hash of the Gmail id, so logging the same send twice is recognised. */
export const messageKey = (messageId: string) => sha256(`gmail:${messageId}`)

export function sentMark(c: CheckedSent, actor: string, activity: string): SentMark {
  return { at: c.sentAt, by: actor, activity, to: c.to, subject: c.subject, hash: c.hash, message_key: messageKey(c.messageId), skill_version: c.skillVersion, ...(c.threadUrl ? { thread_url: c.threadUrl } : {}) }
}

/**
 * Whether this task may take this send: the caller's own task, open; or already completed by this very send (then the
 * call is a repeat and nothing changes). Returns "repeat" for the second case.
 */
export function sentRefusal(task: Record<string, unknown> | null, assignee: string, messageId: string): WorkRefused | "repeat" | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (String(task.assigned_to ?? "").trim().toLowerCase() !== assignee.trim().toLowerCase()) return new WorkRefused("That task is not assigned to you.", "not-yours")
  const sent = task.sent as Partial<SentMark> | undefined
  if (sent && sent.message_key === messageKey(messageId)) return "repeat"
  if (!OPEN(task.status)) return new WorkRefused("That task is already closed. The email was not logged against it; tell the person.", "closed")
  return null
}

/** Whether the person's assistant may send now: the same switch the working tools obey. */
export const canSend = (c: { stopped: boolean; skills: Record<string, string> }) => workAllowed(c) === null

// ── close_task ───────────────────────────────────────────────────────────────────────────────────────────────────
// Founder, 2026-12-01 ("yes, both"): Polí found "the 434 connector can create tasks but has no tool to close one".
// Each person closes their own; an admin (CLOSE_ANY_ROLES) closes anyone's. The note is kept on the task as a comment by
// the person who closed it; the ledger records who, which task, and the note's hash.

export interface CloseTaskInput {
  ref: string
  note: string
  skill_version: string
}

export interface CheckedClose {
  ref: string
  note: string
  skillVersion: string
  /** sha256 of the note, the ledger's `hashes.input`. */
  hash: string
}

/** close_task's input, checked. Only a task reference (TSK-142) names the task. Throws WorkRefused. */
export function checkClose(i: CloseTaskInput, via?: Via): CheckedClose {
  const r = parseRef(i.ref, { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  const note = text(i.note, "note", 2000, { min: 3 })
  return { ref: r.ref, note, skillVersion: skillVersionOf(i.skill_version, via), hash: sha256(note) }
}

/** Who is closing: their assignee name, whether their role closes anyone's, and (for the founder) his To do's sources. */
export interface Closer {
  assignee: string
  admin: boolean
  founderSources?: readonly string[]
}

/** Whether this task is the caller's own: assigned to them, or (for the founder) one of his To do's unassigned rows. */
export function isOwnTask(task: Record<string, unknown>, who: Closer): boolean {
  if (String(task.assigned_to ?? "").trim().toLowerCase() === who.assignee.trim().toLowerCase()) return true
  return !!who.founderSources?.includes(String(task.source ?? "")) && !String(task.assigned_to ?? "").trim()
}

/** Why the caller may not close this task, or null when they may. */
export function closeRefusal(task: Record<string, unknown> | null, who: Closer): WorkRefused | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (!who.admin && !isOwnTask(task, who)) return new WorkRefused("That task is not assigned to you. You can close only your own tasks.", "not-yours")
  if (!OPEN(task.status)) return new WorkRefused("That task is already closed. Nothing changed.", "closed")
  return null
}

/** The comment the note becomes on the task, in the CRM's TaskComment shape. */
export function closeComment(c: CheckedClose, who: { name: string; email: string }, id: string, now: string) {
  return { id, content: `Closed: ${c.note}`, author_name: who.name, author_email: who.email, created_at: now }
}

/** What the task records about its closing: who, when, for whom, and the note's hash (the comment holds the words). */
export interface ClosedMark {
  at: string
  by: string
  /** True when the closer was not the task's assignee (an admin closing someone else's task). */
  for_other: boolean
  note_hash: string
  /** The Chief of Staff version, or for a Slack command `via` instead (decision D2). */
  skill_version?: string
  via?: Via
}

// ── log_email ────────────────────────────────────────────────────────────────────────────────────────────────────
// Founder, 2026-12-01 ("yes, both"): Polí found "the CRM's logging tool only records emails tied to a task". log_email
// stores an email the caller sent from their own Gmail when no task exists for it, linked to the contact by address
// (the first recipient), as log_sent_email's message record is. It sends nothing and completes nothing. For an email
// that answers a task, log_sent_email stays the tool.

export type LogEmailInput = Omit<LogSentInput, "ref">

/** log_email's input, checked: log_sent_email's rules, without a task. */
export function checkLogEmail(i: LogEmailInput, now: string): Omit<CheckedSent, "ref"> {
  const { ref: _ref, ...rest } = checkSent({ ...i, ref: "TSK-1" }, now)
  void _ref
  return rest
}

// ── add_task_note ────────────────────────────────────────────────────────────────────────────────────────────────
// Polí slice 4 (founder, 2026-12-05, "approved"): the pilot's Slack `note`, on the connector. A progress or result note
// on a task the caller owns (assigned it) or is assigned, kept as their comment; the ledger records who, which task and
// the note's hash. Offered in MCP with skill:chief-of-staff, under the version gate, and in Slack as `note`.

export const NOTE_KINDS = ["progress", "result"] as const
export type NoteKind = (typeof NOTE_KINDS)[number]

export interface AddNoteInput {
  ref: string
  note: string
  kind?: string
  skill_version: string
}

export interface CheckedNote {
  ref: string
  note: string
  kind: NoteKind
  skillVersion: string
  /** sha256 of the note, the ledger's `hashes.input`. */
  hash: string
}

/** add_task_note's input, checked. Only a task reference (TSK-142) names the task. Throws WorkRefused. */
export function checkNote(i: AddNoteInput, via?: Via): CheckedNote {
  const r = parseRef(i.ref, { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  const kind = i.kind === undefined || i.kind === "" ? "progress" : i.kind
  if (!(NOTE_KINDS as readonly string[]).includes(kind)) throw new WorkRefused(`kind is one of ${NOTE_KINDS.join(", ")}.`, "bad-input")
  const note = text(i.note, "note", NOTE_MAX, { min: 3 })
  return { ref: r.ref, note, kind: kind as NoteKind, skillVersion: skillVersionOf(i.skill_version, via), hash: sha256(note) }
}

/** Whether the caller may note this task: assigned to them, assigned by them, or (the founder) one of his To do's rows. */
export function noteRefusal(task: Record<string, unknown> | null, who: Closer): WorkRefused | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  const by = String(task.assigned_by ?? "").trim().toLowerCase()
  if (!isOwnTask(task, who) && by !== who.assignee.trim().toLowerCase()) return new WorkRefused("That task is not yours: you can note only a task you own or are assigned.", "not-yours")
  if (!OPEN(task.status)) return new WorkRefused("That task is closed. Nothing was written.", "closed")
  return null
}

/** The comment the note becomes on the task, in the CRM's TaskComment shape. */
export function noteComment(c: CheckedNote, who: { name: string; email: string }, id: string, now: string) {
  return { id, content: `${c.kind === "result" ? "Result" : "Progress"}: ${c.note}`, author_name: who.name, author_email: who.email, created_at: now }
}

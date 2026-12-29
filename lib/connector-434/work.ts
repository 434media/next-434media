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
 *  - `update_task`, `undo_task_edit` and `hand_task_to_teammate` (To do hand-off fix; the founder's "Approve",
 *    2026-12-14): change the caller's own task through an allow-list of fields, with its value before kept and a
 *    two-minute Undo; and, for the founder alone, hand one of his rows to a teammate on his quoted words. Offered only
 *    while the published Chief of Staff is at least TASK_TOOLS_FLOOR, the version that documents them (review H3).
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
import { POLI_SKILL, CONNECTOR_SOURCE, SECURITY_CLOSE_REFUSAL, SECURITY_ROW_CLOSERS, SECURITY_SOURCE, closesSecurityRow } from "../agent/poli"
import { BRANDS } from "../../components/crm/types"
import { ASSISTANT_IDS, RESERVED_AGENT_IDS, agentLabel, nextOwnerForViewer, normalizeNextOwner, type AssistantId, type NextOwner } from "../next-owner"
import { wrappedLinks } from "./draft-rules"
import { FOUNDER_TODO_SOURCES } from "../founder-rows"
import { NO_DEFERRAL, OPEN_READ_LIMIT, isDeferral, isOpenTask, isRealDay } from "../task-rule"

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
export const UPDATE_OBJECTIVE = "connector-update-task"
export const HAND_OBJECTIVE = "connector-hand-task"
/** The contact tools' objectives (TSK-116). Remove and restore are apart, because only removes have a limit of their own. */
export const ADD_CONTACT_OBJECTIVE = "connector-add-contact"
export const UPDATE_CONTACT_OBJECTIVE = "connector-update-contact"
export const REMOVE_CONTACT_OBJECTIVE = "connector-remove-contact"
export const RESTORE_CONTACT_OBJECTIVE = "connector-restore-contact"
/** The deal tools' objectives (TSK-180). */
export const CREATE_DEAL_OBJECTIVE = "connector-create-deal"
export const UPDATE_DEAL_OBJECTIVE = "connector-update-deal"
export const CONNECTOR_OBJECTIVES = [
  CREATE_OBJECTIVE, DRAFT_OBJECTIVE, SENT_OBJECTIVE, CLOSE_OBJECTIVE, LOGGED_OBJECTIVE, NOTE_OBJECTIVE, UPDATE_OBJECTIVE, HAND_OBJECTIVE,
  ADD_CONTACT_OBJECTIVE, UPDATE_CONTACT_OBJECTIVE, REMOVE_CONTACT_OBJECTIVE, RESTORE_CONTACT_OBJECTIVE,
  CREATE_DEAL_OBJECTIVE, UPDATE_DEAL_OBJECTIVE,
] as const
/** At most this many contacts removed an hour (TSK-116), on top of WRITES_PER_HOUR. A restore does not count. */
export const REMOVES_PER_HOUR = 10

/**
 * The Chief of Staff version that documents the task tools (update_task, undo_task_edit, hand_task_to_teammate) and the
 * new inputs on the old ones (next_owner, web_links, assistant, my_open_tasks' next_owner filter). Below it they are not
 * offered, and the server refuses them, so a run on an older SOP never meets a tool its rules do not cover (review H3).
 */
export const TASK_TOOLS_FLOOR = "1.11.0"

/**
 * The Chief of Staff version that documents the contact tools (TSK-116: read_contact, add_contact, update_contact,
 * remove_contact). A floor of its own: a version that documents the task tools says nothing about contacts. Below it
 * they are neither listed nor run, so they ship switched off.
 */
export const CONTACT_TOOLS_FLOOR = "1.12.0"

/**
 * The Chief of Staff version that documents the deal tools (TSK-180: read_deal, create_deal, update_deal). Below it they
 * are neither listed nor run, so they ship switched off.
 */
export const DEAL_TOOLS_FLOOR = "1.13.0"

/** Whether a published version is at least a floor. Unknown or unreadable: no (fails closed). */
function atLeast(published: string | null | undefined, floor: string): boolean {
  const parts = (v: string) => v.split(".").map((n) => Number(n))
  if (!published || !VERSION.test(published)) return false
  const [a, b] = [parts(published), parts(floor)]
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}
/** Whether the published Chief of Staff version is at least TASK_TOOLS_FLOOR. */
export const taskToolsOffered = (published: string | null | undefined): boolean => atLeast(published, TASK_TOOLS_FLOOR)
/** Whether the published Chief of Staff version is at least CONTACT_TOOLS_FLOOR. */
export const contactToolsOffered = (published: string | null | undefined): boolean => atLeast(published, CONTACT_TOOLS_FLOOR)
/** Whether the published Chief of Staff version is at least DEAL_TOOLS_FLOOR. */
export const dealToolsOffered = (published: string | null | undefined): boolean => atLeast(published, DEAL_TOOLS_FLOOR)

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
 * full admin) can close anyone's"). Everyone else closes only their own, and so does everyone but the founder in Slack
 * (`Closer.ownOnly`, TSK-40). The role is the admin gate's, read on every call.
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
/** The most open CRM tasks my_open_tasks reads. A read that did not get them all says so (`read_capped`), never silently. */
export const TASK_READ_CAP = OPEN_READ_LIMIT
/** A saved draft keeps at most this many earlier versions. */
export const DRAFT_REVISIONS_KEPT = 5

export const TASK_PRIORITIES = ["low", "medium", "high", "urgent"] as const
/** The CRM's stored brand values, from their owner (components/crm/types.ts BRANDS). */
export const TASK_BRANDS: readonly string[] = BRANDS

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/

export class WorkRefused extends Error {
  /** `record`: the id of the record the refusal is about, when one was found. Logged, so never what a caller typed. */
  constructor(message: string, readonly code: string, readonly record?: string) {
    super(message)
    this.name = "WorkRefused"
  }
}

/** One text input, checked and trimmed. Shared with the contact and deal tools (./contacts.ts, ./deals.ts). */
export const text = (v: unknown, field: string, max: number, opts: { min?: number; oneLine?: boolean } = {}): string => {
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

/**
 * Which assistant says it made a write: a skill id (lib/next-owner.ts ASSISTANT_IDS). Attribution, not a permission:
 * Polí and the coordinator both reach the connector under the founder's sign-in. Required on the task tools, optional
 * on the older writes. Undefined when absent and not required.
 */
export function assistantOf(v: unknown, required: boolean): AssistantId | undefined {
  if (v === undefined || v === null || v === "") {
    if (required) throw new WorkRefused(`assistant is required: one of ${ASSISTANT_IDS.join(", ")}. Nothing was written.`, "bad-input")
    return undefined
  }
  if (typeof v !== "string" || !(ASSISTANT_IDS as readonly string[]).includes(v)) throw new WorkRefused(`assistant is one of ${ASSISTANT_IDS.join(", ")}.`, "bad-input")
  return v as AssistantId
}

/** Whether a call used one of the inputs that come with TASK_TOOLS_FLOOR, so the server checks the floor first. */
export const usesTaskToolInputs = (i: object, keys: readonly string[]) =>
  keys.some((k) => { const v = (i as Record<string, unknown>)[k]; return v !== undefined && v !== null && v !== "" })

/** The hosts a task's links may point at (open question 6, as written): one constant, extended by a one-line change. */
export const WEB_LINK_HOSTS: readonly string[] = [
  "mail.google.com", "docs.google.com", "drive.google.com", "calendar.google.com",
  "github.com", "claude.ai", "434media.com", "www.434media.com", "vercel.com",
]
export const WEB_LINKS_MAX = 10
export const WEB_LINK_CHARS = 500

/**
 * A task's links, checked: the full list, at most WEB_LINKS_MAX, each an https link of at most WEB_LINK_CHARS on an
 * allowed host, with no user name or password and no redirect wrapper, de-duplicated. Stored links are clickable on To
 * do, so an injected email must not be able to plant one there (review M4). A link elsewhere goes in a note as text.
 */
export function checkWebLinks(v: unknown): string[] {
  if (!Array.isArray(v)) throw new WorkRefused("web_links is the full list of the task's https links ([] removes them).", "bad-input")
  if (v.length > WEB_LINKS_MAX) throw new WorkRefused(`web_links holds at most ${WEB_LINKS_MAX} links.`, "bad-link")
  const out: string[] = []
  for (const raw of v) {
    const s = typeof raw === "string" ? raw.trim() : ""
    const shown = `"${s.slice(0, 80)}"`
    if (!s || s.length > WEB_LINK_CHARS) throw new WorkRefused(`web_links: each link is 1 to ${WEB_LINK_CHARS} characters.`, "bad-link")
    let u: URL
    try {
      if (/\s/.test(s)) throw new Error("space")
      u = new URL(s)
    } catch {
      throw new WorkRefused(`web_links: ${shown} is not a link.`, "bad-link")
    }
    if (u.protocol !== "https:") throw new WorkRefused(`web_links: ${shown} is not an https link.`, "bad-link")
    if (u.username || u.password) throw new WorkRefused(`web_links: ${shown} carries a user name or password.`, "bad-link")
    if (!WEB_LINK_HOSTS.includes(u.hostname.toLowerCase())) {
      throw new WorkRefused(`web_links: ${u.hostname} is not an allowed host (${WEB_LINK_HOSTS.join(", ")}). Put any other link in a note as text.`, "bad-link")
    }
    // The known wrappers, and Google's own /url redirect on an allowed Google host (docs.google.com/url?q=...).
    if (wrappedLinks(s).length || (u.hostname.endsWith(".google.com") && u.pathname === "/url")) throw new WorkRefused(`web_links: ${shown} is a redirect wrapper. Use the target link itself.`, "bad-link")
    out.push(u.href)
  }
  return [...new Set(out)]
}

export interface CreateTaskInput {
  title: string
  description?: string
  due_date?: string
  priority?: string
  brand?: string
  skill_version: string
  source_key?: string
  /** From TASK_TOOLS_FLOOR: who acts next (lib/next-owner.ts), checked and stamped by the server. */
  next_owner?: unknown
  /** From TASK_TOOLS_FLOOR: the task's record links (checkWebLinks). */
  web_links?: string[]
  /** From TASK_TOOLS_FLOOR: which assistant made it (assistantOf). */
  assistant?: string
}

/** create_task's inputs that come with TASK_TOOLS_FLOOR. */
export const CREATE_TASK_TOOL_INPUTS = ["next_owner", "web_links", "assistant"] as const

export interface CheckedCreate {
  title: string
  description: string
  due_date: string
  priority: (typeof TASK_PRIORITIES)[number]
  brand?: string
  skillVersion: string
  /** sha256 of the caller's actor and the item's key, so one key in two people's hands is two keys. */
  sourceKeyHash?: string
  webLinks?: string[]
  assistant?: AssistantId
  /** As given; checked against the catalog and the roster, and stamped, before the write (lib/next-owner.ts). */
  nextOwner?: unknown
}

/** A new row's date: every row has one (lib/task-rule.ts), so a create without it is refused by name and nothing is made up. */
function newDueDateOf(v: unknown): string {
  if (v === undefined || v === null || v === "") throw new WorkRefused("due_date is missing: every row has a date. Give the day it is due, YYYY-MM-DD. Nothing was written.", "date-required")
  if (!isRealDay(v)) throw new WorkRefused("due_date is a real date, YYYY-MM-DD. Nothing was written.", "bad-input")
  return v
}

/** create_task's input, checked. Throws WorkRefused. */
export function checkCreate(i: CreateTaskInput, actor: string, via?: Via): CheckedCreate {
  const out: Omit<CheckedCreate, "due_date"> = {
    title: text(i.title, "title", 140, { min: 3, oneLine: true }),
    description: i.description === undefined || i.description === "" ? "" : text(i.description, "description", 4000),
    priority: "medium",
    skillVersion: skillVersionOf(i.skill_version, via),
  }
  if (i.web_links !== undefined) out.webLinks = checkWebLinks(i.web_links)
  const assistant = assistantOf(i.assistant, false)
  if (assistant) out.assistant = assistant
  if (i.next_owner !== undefined && i.next_owner !== null) out.nextOwner = i.next_owner
  if (i.priority !== undefined && i.priority !== "") {
    if (!(TASK_PRIORITIES as readonly string[]).includes(i.priority)) throw new WorkRefused(`priority is one of ${TASK_PRIORITIES.join(", ")}.`, "bad-input")
    out.priority = i.priority as CheckedCreate["priority"]
  }
  if (i.brand !== undefined && i.brand !== "") {
    if (!TASK_BRANDS.includes(i.brand)) throw new WorkRefused(`brand is one of ${TASK_BRANDS.join(", ")}.`, "bad-input")
    out.brand = i.brand
  }
  if (i.source_key !== undefined && i.source_key !== "") out.sourceKeyHash = sha256(`${actor}\n${text(i.source_key, "source_key", 300, { oneLine: true })}`)
  // Last, so a call made without loading the SOP is told that first.
  return { ...out, due_date: newDueDateOf(i.due_date) }
}

/** How a write records what it ran under: `skill_version`, or for a Slack command `via` (decision D2). */
export const provenance = (skillVersion: string): { skill_version: string } | { via: Via } =>
  skillVersion === SLACK_VIA ? { via: SLACK_VIA } : { skill_version: skillVersion }

/**
 * The CRM task create_task writes: assigned to the caller, by the caller, created by the caller (so it stays theirs if
 * it is later put on the founder's list; lib/founder-rows.ts isRowCreator), marked as the connector's. `nextOwner` is the
 * checked, stamped value (null or absent: the owner acts next, stored as no field).
 */
export function connectorTaskRecord(c: CheckedCreate, who: { assignee: string; actor: string }, ref: string, now: string, nextOwner?: NextOwner | null): Record<string, unknown> {
  return {
    ref,
    title: c.title,
    description: c.description,
    assigned_to: who.assignee,
    assigned_by: who.assignee,
    created_by: who.assignee,
    status: "not_started",
    priority: c.priority,
    due_date: c.due_date,
    ...(c.brand ? { brand: c.brand } : {}),
    ...(c.webLinks?.length ? { web_links: c.webLinks } : {}),
    ...(nextOwner ? { next_owner: nextOwner } : {}),
    source: CONNECTOR_SOURCE,
    connector: { by: who.actor, ...provenance(c.skillVersion), ...(c.sourceKeyHash ? { source_key: c.sourceKeyHash } : {}), ...(c.assistant ? { assistant: c.assistant } : {}) },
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
  /** From TASK_TOOLS_FLOOR (assistantOf). */
  assistant?: string
}

export interface CheckedDraft {
  ref: string
  subject: string
  body: string
  skillVersion: string
  threadUrl?: string
  assistant?: AssistantId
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
  const assistant = assistantOf(i.assistant, false)
  return {
    ref: r.ref,
    subject: i.subject === undefined || i.subject === "" ? "" : text(i.subject, "subject", 200, { oneLine: true }),
    body: text(i.body, "body", 10000),
    skillVersion: skillVersionOf(i.skill_version),
    ...(threadUrlOf(i.thread_url) ? { threadUrl: threadUrlOf(i.thread_url) } : {}),
    ...(assistant ? { assistant } : {}),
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
  /** Which assistant saved it, as it says (assistantOf). */
  assistant?: string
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
  return { subject: d.subject, body: d.body, skill_version: d.skillVersion, ...(thread ? { thread_url: thread } : {}), by: actor, saved_at: now, hash: draftHash(d.subject, d.body), ...(previous.length ? { previous } : {}), ...(d.assistant ? { assistant: d.assistant } : {}) }
}

/** Why a task may not take the caller's draft, or null when it may. */
export function draftRefusal(task: Record<string, unknown> | null, assignee: string): WorkRefused | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (String(task.assigned_to ?? "").trim().toLowerCase() !== assignee.trim().toLowerCase()) return new WorkRefused("That task is not assigned to you. A draft is saved only on your own task.", "not-yours")
  if (!isOpenTask(task.status)) return new WorkRefused("That task is closed.", "closed")
  return null
}

/** The most a note may hold (add_task_note). */
export const NOTE_MAX = 2000
/** The most of a latest note my_open_tasks returns: a whole note with its "Progress: " or "Result: " prefix. */
export const LATEST_NOTE_MAX = NOTE_MAX + 20

/**
 * A task's latest note, as my_open_tasks returns it: the newest comment on the task with any text, whether written with
 * add_task_note, update_task's note, Slack's `note` or the admin. A held-by or progress note lives there (founder,
 * 2026-12-14, "Approved"); the description changes only through update_task, and only for a caller who read it whole
 * (its description_hash). `author` is the name the comment carries; no address leaves.
 */
export interface LatestNote {
  text: string
  author: string | null
  at: string | null
}

/**
 * A task's comments that have text, newest first: the latest `created_at` first, and of comments with none (or equal
 * ones), the one stored last first. Each cut at LATEST_NOTE_MAX. Read from the task document itself.
 */
export function notesOf(comments: unknown): LatestNote[] {
  if (!Array.isArray(comments)) return []
  const notes: { note: LatestNote; time: number; at: number }[] = []
  comments.forEach((c, at) => {
    if (!c || typeof c !== "object") return
    const { content, author_name, created_at } = c as Record<string, unknown>
    const text = typeof content === "string" ? content.trim() : ""
    if (!text) return
    const parsed = typeof created_at === "string" ? Date.parse(created_at) : NaN
    const author = typeof author_name === "string" && author_name.trim() ? author_name.trim() : null
    notes.push({ note: { text: text.slice(0, LATEST_NOTE_MAX), author, at: Number.isFinite(parsed) ? (created_at as string) : null }, time: Number.isFinite(parsed) ? parsed : -Infinity, at })
  })
  return notes.sort((x, y) => y.time - x.time || y.at - x.at).map((n) => n.note)
}

/** The newest of a task's comments that has text (notesOf's first). Null when there is none. */
export function latestNoteOf(comments: unknown): LatestNote | null {
  return notesOf(comments)[0] ?? null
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
  /**
   * Who acts next (lib/next-owner.ts), as the caller may see it: a private Person's name only to the founder. Null: the
   * owner (added with the task tools; fields are only added).
   */
  next_owner: NextOwner | null
  /** The task's record links. */
  web_links: string[]
  /** The linked opportunity: its id and its OPP reference (null when it has none or it could not be read), or null. */
  opportunity: { id: string; ref: string | null } | null
}

/**
 * One task read whole (my_open_tasks with a ref), whatever its status: the full description and its hash (update_task
 * takes the hash to replace the description, so only a caller who read it whole replaces it; review M8), and its notes,
 * newest first, at most TASK_NOTES_MAX and within the page's size.
 */
export interface TaskDetailRow extends OpenTaskRow {
  description_hash: string
  notes: LatestNote[]
  /** How many notes the task has; more than `notes` holds when the cap or the page's size cut them. */
  notes_total: number
}

export const TASK_NOTES_MAX = 20

/** sha256 of a task's stored description, as update_task compares it. */
export const descriptionHashOf = (data: Record<string, unknown>) => sha256(typeof data.description === "string" ? data.description : "")

/** A task as a row, for the caller: `founder` decides whether a private Person's name shows. */
function rowOf(id: string, data: Record<string, unknown>, viewer: { founder?: boolean }, descriptionMax: number): OpenTaskRow {
  const s = (v: unknown) => (typeof v === "string" ? v : null)
  const opp = s(data.opportunity_id)?.trim()
  return {
    ref: s(data.ref),
    id,
    title: s(data.title) ?? "",
    description: (s(data.description) ?? "").slice(0, descriptionMax),
    status: s(data.status) ?? "not_started",
    priority: s(data.priority),
    due_date: s(data.due_date),
    source: s(data.source),
    has_draft: !!(data.reply_draft && typeof data.reply_draft === "object"),
    latest_note: latestNoteOf(data.comments),
    next_owner: nextOwnerForViewer(normalizeNextOwner(data.next_owner), viewer) ?? null,
    web_links: Array.isArray(data.web_links) ? data.web_links.filter((l): l is string => typeof l === "string") : [],
    opportunity: opp ? { id: opp, ref: null } : null,
  }
}

/** One task read whole, for the caller (TaskDetailRow). */
export function taskDetailRow(id: string, data: Record<string, unknown>, viewer: { founder?: boolean }): TaskDetailRow {
  const all = notesOf(data.comments)
  const row: TaskDetailRow = { ...rowOf(id, data, viewer, Infinity), description_hash: descriptionHashOf(data), notes: [], notes_total: all.length }
  let size = JSON.stringify(row).length
  for (const n of all.slice(0, TASK_NOTES_MAX)) {
    const add = JSON.stringify(n).length + 1
    if (size + add > OPEN_TASKS_PAGE_CHARS) break
    row.notes.push(n)
    size += add
  }
  return row
}

/**
 * my_open_tasks' next_owner filter: the rows whose next owner is the owner (no next_owner), anyone outside 434, or one
 * agent by its skill id (the coordinator's queue is `{ kind: "agent", agent: "build-coordinator" }`).
 */
export interface NextOwnerFilter {
  kind: "owner" | "agent" | "person"
  agent?: string
}

/** The filter, checked: an agent id is a catalog skill or a reserved id (lib/next-owner.ts). Throws WorkRefused. */
export function checkNextOwnerFilter(raw: unknown, agentIds: readonly string[]): NextOwnerFilter {
  const bad = (why: string) => new WorkRefused(`next_owner (the filter) ${why}.`, "bad-input")
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("is { kind, agent? }")
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o)) if (k !== "kind" && k !== "agent" && o[k] !== undefined) throw bad(`takes kind and agent, not ${k}`)
  if (o.kind === "owner" || o.kind === "person") {
    if (o.agent !== undefined) throw bad(`of kind ${o.kind} takes no agent`)
    return { kind: o.kind }
  }
  if (o.kind !== "agent") throw bad("kind is owner, agent or person")
  const allowed = [...new Set([...agentIds, ...RESERVED_AGENT_IDS])].sort()
  if (typeof o.agent !== "string" || !allowed.includes(o.agent)) throw bad(`agent is a skill id: ${allowed.join(", ")}`)
  return { kind: "agent", agent: o.agent }
}

/** Whether a stored task matches the filter. No next_owner (or an unreadable one) is the owner. */
export function matchesNextOwner(data: Record<string, unknown>, f: NextOwnerFilter): boolean {
  const n = normalizeNextOwner(data.next_owner)
  if (f.kind === "owner") return !n
  if (f.kind === "person") return n?.kind === "person"
  return n?.kind === "agent" && n.agent === f.agent
}

/** The filter as the cursor carries it. */
const filterKey = (f: NextOwnerFilter | null | undefined) => (!f ? null : f.kind === "agent" ? `agent:${f.agent}` : f.kind)

/** The filter in words, for the notice. */
const filterWords = (f: NextOwnerFilter) =>
  f.kind === "owner" ? "the owner (you)" : f.kind === "person" ? "someone outside 434" : `${agentLabel(f.agent ?? "")} (${f.agent})`

/** The founder's To do rows that carry no assignee (lib/founder-rows.ts, which says whose a row is). */
export { FOUNDER_TODO_SOURCES } from "../founder-rows"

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
export function encodeCursor(key: RowKey, filter?: NextOwnerFilter | null): string {
  // Unfiltered pages keep the first cursor's shape; a filtered page's cursor (v2) carries its filter.
  const body = filter ? { v: 2, after: key, f: filterKey(filter) } : { v: 1, after: key }
  return Buffer.from(JSON.stringify(body)).toString("base64url")
}

/**
 * The place a cursor names. A cursor from another filter (or none) is refused, so pages of two lists never mix: v1 is
 * the unfiltered list's, v2 carries its filter.
 */
export function decodeCursor(cursor: string, filter?: NextOwnerFilter | null): RowKey {
  const bad = () => new WorkRefused("cursor is not one my_open_tasks returned. Call my_open_tasks without a cursor to start from the first page.", "bad-input")
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch {
    throw bad()
  }
  const p = (parsed ?? {}) as { v?: unknown; after?: unknown; f?: unknown }
  const after = p.after
  if ((p.v !== 1 && p.v !== 2) || !Array.isArray(after) || after.length !== 4 || (after[0] !== 0 && after[0] !== 1) || !after.slice(1).every((s) => typeof s === "string")) throw bad()
  const cursorFilter = p.v === 2 ? p.f : null
  if (p.v === 2 && typeof p.f !== "string") throw bad()
  if (cursorFilter !== filterKey(filter)) {
    throw new WorkRefused("That cursor belongs to a list with another next_owner filter. Call my_open_tasks again with the same filter as the first page, or without a cursor to start again.", "bad-input")
  }
  return after as RowKey
}

/** One page of my_open_tasks: the rows, and how they stand against all of the caller's open rows. */
export interface OpenTaskPage {
  /** All of the caller's open tasks (with a filter, those it matches; with a ref, the one task whatever its status). */
  total_open: number
  /** The rows this response holds. */
  returned: number
  /** Open rows this response does not hold: total_open - returned. */
  left_out: number
  /** Present only when more rows come after this page: pass it back as `cursor` (MCP pagination's nextCursor). */
  next_cursor?: string
  /** A plain sentence, present whenever left_out is not 0, the read was capped, a filter applied, or a task read by ref is not open. */
  notice?: string
  tasks: OpenTaskRow[]
}

/**
 * The page of `rows` (all of the caller's open rows, in order) that starts after `cursor`, or the first page. A page
 * stops at OPEN_TASKS_PAGE_ROWS rows or OPEN_TASKS_PAGE_CHARS of JSON, whichever comes first, and holds at least one row.
 */
export function openTaskPage(rows: OpenTaskRow[], cursor?: string, readCapped = false, filter?: NextOwnerFilter | null): OpenTaskPage {
  const after = cursor ? decodeCursor(cursor, filter) : null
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
  if (later > 0) page.next_cursor = encodeCursor(rowKey(tasks[tasks.length - 1]), filter)
  const said: string[] = []
  if (filter) said.push(`Filtered to tasks whose next owner is ${filterWords(filter)}: total_open, returned, left_out count those tasks only, not all of your open tasks.`)
  if (page.left_out > 0) {
    const span = tasks.length ? ` (rows ${before + 1} to ${before + tasks.length}, earliest due first, undated last)` : ""
    said.push(`This response holds ${tasks.length} of your ${rows.length} open tasks${span}.`)
    said.push(later > 0
      ? `${later} more come after these: call my_open_tasks again with cursor set to next_cursor, and repeat until there is no next_cursor.`
      : "These are the last.")
    if (before > 0) said.push(`The first ${before} came on earlier pages.`)
    said.push("Read every page before writing a brief or saying what is open.")
  }
  if (readCapped) said.push(`The CRM read stopped at ${TASK_READ_CAP} open tasks and there are more, so open tasks may be missing from every page: say so to the person, and tell the founder.`)
  if (said.length) page.notice = said.join(" ")
  return page
}

/** Whether a task is the caller's for my_open_tasks: assigned to them, or (the founder) one of his To do's sources. */
export const isListedFor = (data: Record<string, unknown>, assignee: string, founderSources: readonly string[] = []) =>
  String(data.assigned_to ?? "").trim().toLowerCase() === assignee.trim().toLowerCase() || founderSources.includes(String(data.source ?? ""))

/**
 * The caller's open tasks, all of them, earliest due first and undated last: rows assigned to them, and for the founder
 * (`founderSources`) also the rows whose source makes them his. A `ref` narrows to one; a `filter` to the rows whose
 * next owner matches. Each row once. Paged by openTaskPage; nothing is cut here but each description, at 1,000.
 */
export function openTaskRows(docs: { id: string; data: Record<string, unknown> }[], assignee: string, ref?: string, founderSources: readonly string[] = [], opts: { founder?: boolean; filter?: NextOwnerFilter | null } = {}): OpenTaskRow[] {
  const want = ref ? parseRef(ref)?.ref ?? "\u0000" : null
  const filter = opts.filter
  return [...new Map(docs.map((d) => [d.id, d])).values()]
    .filter(({ data }) => isListedFor(data, assignee, founderSources) && isOpenTask(data.status))
    .filter(({ data }) => !want || data.ref === want)
    .filter(({ data }) => !filter || matchesNextOwner(data, filter))
    .map(({ id, data }) => rowOf(id, data, { founder: opts.founder }, 1000))
    .sort((x, y) => compareKeys(rowKey(x), rowKey(y)))
}

/** How many connector writes this actor made in the hour before `now`, from their ledger tasks. */
export function writesInLastHour(tasks: { requestedBy?: unknown; objective?: unknown; createdAt?: unknown }[], actor: string, now: string): number {
  const since = Date.parse(now) - HOUR_MS
  return tasks.filter((t) => t.requestedBy === actor && (CONNECTOR_OBJECTIVES as readonly string[]).includes(String(t.objective)) && Date.parse(String(t.createdAt)) >= since).length
}

/** How many contacts this actor removed in the hour before `now`, over the same ledger tasks. Restores do not count. */
export function removesInLastHour(tasks: { requestedBy?: unknown; objective?: unknown; createdAt?: unknown }[], actor: string, now: string): number {
  return writesInLastHour(tasks.filter((t) => t.objective === REMOVE_CONTACT_OBJECTIVE), actor, now)
}

/**
 * Whether another contact is being added right now: a ledger task still `running` that was made in the last minute. The
 * connector's calls end at 30 seconds, so an older one died and holds nobody up.
 */
export function addInProgress(tasks: { objective?: unknown; createdAt?: unknown; state?: unknown }[], now: string): boolean {
  return tasks.some((t) => t.objective === ADD_CONTACT_OBJECTIVE && t.state === "running" && Date.parse(String(t.createdAt)) >= Date.parse(now) - 60_000)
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
  /** From TASK_TOOLS_FLOOR (assistantOf). */
  assistant?: string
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
  assistant?: AssistantId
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
  const assistant = assistantOf(i.assistant, false)
  return {
    ...(assistant ? { assistant } : {}),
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
  /** Which assistant logged it, as it says. */
  assistant?: string
}

/** The message's key on the task: a hash of the Gmail id, so logging the same send twice is recognised. */
export const messageKey = (messageId: string) => sha256(`gmail:${messageId}`)

export function sentMark(c: CheckedSent, actor: string, activity: string): SentMark {
  return { at: c.sentAt, by: actor, activity, to: c.to, subject: c.subject, hash: c.hash, message_key: messageKey(c.messageId), skill_version: c.skillVersion, ...(c.threadUrl ? { thread_url: c.threadUrl } : {}), ...(c.assistant ? { assistant: c.assistant } : {}) }
}

/**
 * Whether this task may take this send: the caller's own task, open; or already completed by this very send (then the
 * call is a repeat and nothing changes). Returns "repeat" for the second case. Never an open security-check row, even
 * one assigned to the caller: logging a send completes the task, and only the security check or the founder closes that
 * row (TSK-115). The email is then stored with log_email instead.
 */
export function sentRefusal(task: Record<string, unknown> | null, assignee: string, messageId: string): WorkRefused | "repeat" | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (String(task.assigned_to ?? "").trim().toLowerCase() !== assignee.trim().toLowerCase()) return new WorkRefused("That task is not assigned to you.", "not-yours")
  const sent = task.sent as Partial<SentMark> | undefined
  if (sent && sent.message_key === messageKey(messageId)) return "repeat"
  if (closesSecurityRow(task, "completed")) {
    return new WorkRefused(`That is a security-check row, and logging a send would complete it: ${SECURITY_ROW_CLOSERS}. The email was not logged against it: store it with log_email, and tell the founder. Nothing was written.`, "security-row")
  }
  if (!isOpenTask(task.status)) return new WorkRefused("That task is already closed. The email was not logged against it; tell the person.", "closed")
  return null
}

/** Whether the person's assistant may send now: the same switch the working tools obey. */
export const canSend = (c: { stopped: boolean; skills: Record<string, string> }) => workAllowed(c) === null

// ── close_task ───────────────────────────────────────────────────────────────────────────────────────────────────
// Founder, 2026-12-01 ("yes, both"): Polí found "the 434 connector can create tasks but has no tool to close one".
// Each person closes their own; an admin (CLOSE_ANY_ROLES) closes anyone's. The note is kept on the task as a comment by
// the person who closed it; the ledger records who, which task, and the note's hash.
// TSK-115 (founder, 2026-12-15): never an open security-check row, whoever asks. The daily security check closes it once
// the fix is confirmed, or the founder in the admin's task drawer (lib/agent/poli.ts SECURITY_ROW_CLOSERS).

export interface CloseTaskInput {
  ref: string
  note: string
  skill_version: string
  /** From TASK_TOOLS_FLOOR (assistantOf). */
  assistant?: string
}

export interface CheckedClose {
  ref: string
  note: string
  skillVersion: string
  /** sha256 of the note, the ledger's `hashes.input`. */
  hash: string
  assistant?: AssistantId
}

/** close_task's input, checked. Only a task reference (TSK-142) names the task. Throws WorkRefused. */
export function checkClose(i: CloseTaskInput, via?: Via): CheckedClose {
  const r = parseRef(i.ref, { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  const note = text(i.note, "note", 2000, { min: 3 })
  const assistant = assistantOf(i.assistant, false)
  return { ref: r.ref, note, skillVersion: skillVersionOf(i.skill_version, via), hash: sha256(note), ...(assistant ? { assistant } : {}) }
}

/**
 * Who is closing: their assignee name, whether their role closes anyone's, (for the founder) his To do's sources, and
 * (for anyone else) whether they created a row of his, which keeps it theirs (lib/founder-rows.ts isRowCreator).
 */
export interface Closer {
  assignee: string
  admin: boolean
  founderSources?: readonly string[]
  createdBy?: (task: Record<string, unknown>) => boolean
  /**
   * A teammate in Slack (TSK-40): whatever their role, they close only a task assigned to them that is not on the
   * founder's list (founder, 2026-12-29), and a row they may not close is answered as one that does not exist, so a
   * refusal never says whether it does.
   */
  ownOnly?: boolean
  /** Whether a row is on the founder's list, whoever it names (lib/founder-rows.ts isFounderRow). With `ownOnly`, absent refuses. */
  onFounderList?: (task: Record<string, unknown>) => boolean
}

const isAssignedTo = (task: Record<string, unknown>, assignee: string) => String(task.assigned_to ?? "").trim().toLowerCase() === assignee.trim().toLowerCase()

/** Whether a teammate in Slack may close this row: theirs, and known not to be on the founder's list. */
const isTheirsAlone = (task: Record<string, unknown>, who: Closer) => isAssignedTo(task, who.assignee) && who.onFounderList?.(task) === false

const noSuchTask = (who: Closer) => new WorkRefused(who.ownOnly ? "You have no task with that reference." : "No task has that reference.", "not-found")

/**
 * Whether this task is the caller's own: assigned to them, (for the founder) one of his To do's unassigned rows, or (for
 * a teammate) a row of his they created (founder, 2026-12-15: "It is their task").
 */
export function isOwnTask(task: Record<string, unknown>, who: Closer): boolean {
  if (isAssignedTo(task, who.assignee)) return true
  if (who.createdBy?.(task)) return true
  return !!who.founderSources?.includes(String(task.source ?? "")) && !String(task.assigned_to ?? "").trim()
}

/** Why the caller may not close this task, or null when they may. An open security-check row: never (TSK-115). */
export function closeRefusal(task: Record<string, unknown> | null, who: Closer): WorkRefused | null {
  if (!task || (who.ownOnly && !isTheirsAlone(task, who))) return noSuchTask(who)
  if (!who.admin && !isOwnTask(task, who)) return new WorkRefused("That task is not assigned to you. You can close only your own tasks.", "not-yours")
  if (closesSecurityRow(task, "completed")) return new WorkRefused(SECURITY_CLOSE_REFUSAL, "security-row")
  if (!isOpenTask(task.status)) return new WorkRefused("That task is already closed. Nothing changed.", "closed")
  return null
}

/** The comment the note becomes on the task, in the CRM's TaskComment shape. */
export function closeComment(c: CheckedClose, who: { name: string; email: string }, id: string, now: string) {
  return { id, content: `Closed: ${c.note}`, author_name: who.name, author_email: who.email, created_at: now, ...(c.assistant ? { assistant: c.assistant } : {}) }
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
  /** Which assistant closed it, as it says. */
  assistant?: string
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
  /** From TASK_TOOLS_FLOOR (assistantOf). */
  assistant?: string
}

export interface CheckedNote {
  ref: string
  note: string
  kind: NoteKind
  skillVersion: string
  /** sha256 of the note, the ledger's `hashes.input`. */
  hash: string
  assistant?: AssistantId
}

/** add_task_note's input, checked. Only a task reference (TSK-142) names the task. Throws WorkRefused. */
export function checkNote(i: AddNoteInput, via?: Via): CheckedNote {
  const r = parseRef(i.ref, { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  const kind = i.kind === undefined || i.kind === "" ? "progress" : i.kind
  if (!(NOTE_KINDS as readonly string[]).includes(kind)) throw new WorkRefused(`kind is one of ${NOTE_KINDS.join(", ")}.`, "bad-input")
  const note = text(i.note, "note", NOTE_MAX, { min: 3 })
  const assistant = assistantOf(i.assistant, false)
  return { ref: r.ref, note, kind: kind as NoteKind, skillVersion: skillVersionOf(i.skill_version, via), hash: sha256(note), ...(assistant ? { assistant } : {}) }
}

/** Whether the caller may note this task: assigned to them, assigned by them, or (the founder) one of his To do's rows. */
export function noteRefusal(task: Record<string, unknown> | null, who: Closer): WorkRefused | null {
  if (!task) return noSuchTask(who)
  const by = String(task.assigned_by ?? "").trim().toLowerCase()
  if (!isOwnTask(task, who) && by !== who.assignee.trim().toLowerCase()) return who.ownOnly ? noSuchTask(who) : new WorkRefused("That task is not yours: you can note only a task you own or are assigned.", "not-yours")
  if (!isOpenTask(task.status)) return new WorkRefused("That task is closed. Nothing was written.", "closed")
  return null
}

/** The comment the note becomes on the task, in the CRM's TaskComment shape. */
export function noteComment(c: CheckedNote, who: { name: string; email: string }, id: string, now: string) {
  return { id, content: `${c.kind === "result" ? "Result" : "Progress"}: ${c.note}`, author_name: who.name, author_email: who.email, created_at: now, ...(c.assistant ? { assistant: c.assistant } : {}) }
}

// ── update_task, undo_task_edit, hand_task_to_teammate ───────────────────────────────────────────────────────────
// To do hand-off fix (the founder's "Approve", 2026-12-14, on the scope page "To do hand-off fix"; plan 2b to 2d).
// One update tool with an allow-list of fields, on the caller's own tasks only, checked in the transaction; every
// change logged with its value before and undoable for two minutes. Handing a row to a teammate stays the founder's
// call: a separate tool, offered to his sign-in alone, with his words quoted. Delete, deal stages and the other owner
// fields are reached by no tool.

/** The fields update_task writes, as stored (lib/ask/edits.ts checkTaskPatch's list for the connector). */
export const CONNECTOR_TASK_FIELDS: readonly string[] = ["due_date", "status", "priority", "title", "description", "web_links", "brand", "opportunity_id", "client_id", "client_name", "next_owner"]
/** The fields a hand-off writes. */
export const HAND_TASK_FIELDS: readonly string[] = ["assigned_to", "next_owner"]

/** The fields update_task changes, as the caller names them. At least one per call. */
export const UPDATE_FIELDS = ["due_date", "next_owner", "status", "priority", "title", "description", "web_links", "opportunity", "brand"] as const
type UpdateField = (typeof UPDATE_FIELDS)[number]
/** What update_task takes besides its fields. */
const UPDATE_META = ["ref", "skill_version", "assistant", "note", "description_hash"]
/** The statuses update_task sets. Completed is close_task's, so closing always carries its note; nothing defers a row. */
export const UPDATE_STATUSES = ["not_started", "in_progress", "blocked"] as const
/** A due date is at most this many years ahead. */
export const MAX_DUE_YEARS = 5

/** Why a key is not update_task's, by name, with what to do instead. */
export function notUpdatable(key: string): string {
  if (key === "assigned_to") return "assigned_to is not changed with update_task: handing a row to a teammate is the founder's call (hand_task_to_teammate, on his own typed words)."
  if (["secondary_assigned_to", "assigned_by", "created_by", "tagged_users"].includes(key)) return `${key} is an owner field: only the founder changes it, in the task drawer.`
  if (["is_opportunity", "disposition", "doc"].includes(key)) return `${key} is a deal field: only the founder moves a deal stage.`
  if (key === "comments") return "comments are not edited: give a note, or use add_task_note."
  if (["opportunity_id", "client_id", "client_name"].includes(key)) return `${key} is set through opportunity (an OPP- reference, or "" to remove it).`
  return `${key} cannot be changed with update_task.`
}

export interface UpdateTaskInput {
  ref: string
  skill_version: string
  assistant: string
  note?: string
  description_hash?: string
  due_date?: string
  next_owner?: unknown
  status?: string
  priority?: string
  title?: string
  description?: string
  web_links?: string[]
  opportunity?: string
  brand?: string
}

export interface CheckedUpdate {
  ref: string
  skillVersion: string
  assistant: AssistantId
  note?: string
  descriptionHash?: string
  due_date?: string
  status?: (typeof UPDATE_STATUSES)[number]
  priority?: (typeof TASK_PRIORITIES)[number]
  title?: string
  description?: string
  web_links?: string[]
  /** An OPP- reference, or "" to remove the link. */
  opportunity?: string
  brand?: string
  /** As given; checked against the catalog and the roster, and stamped, before the write (lib/next-owner.ts). */
  next_owner?: unknown
}

/** A date an assistant sets: a real day, at most MAX_DUE_YEARS ahead. `field` is its name in the refusal. */
export function dayOf(v: unknown, field: string, now: string): string {
  if (!isRealDay(v)) throw new WorkRefused(`${field} is a real date, YYYY-MM-DD. Nothing was written.`, "bad-input")
  const limit = new Date(now)
  limit.setUTCFullYear(limit.getUTCFullYear() + MAX_DUE_YEARS)
  if (Date.parse(`${v}T00:00:00Z`) > limit.getTime()) throw new WorkRefused(`${field} is at most ${MAX_DUE_YEARS} years ahead. Nothing was written.`, "bad-input")
  return v
}

/** A new due date (dayOf). Never cleared: the Process Log wants every row dated. */
export function dueDateOf(v: unknown, now: string): string {
  if (v === "" || v === null) throw new WorkRefused("due_date is never cleared: every row keeps a date. Give the new date. Nothing was written.", "bad-input")
  return dayOf(v, "due_date", now)
}

/**
 * update_task's input, checked as far as it can be without the task. Any key outside the allow-list is refused by name
 * first, so a call carrying a deal or owner field writes nothing whatever else it holds. Throws WorkRefused.
 */
export function checkUpdate(i: unknown, now: string): CheckedUpdate {
  if (!i || typeof i !== "object" || Array.isArray(i)) throw new WorkRefused("update_task takes ref, skill_version, assistant and at least one field.", "bad-input")
  const o = i as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (o[k] !== undefined && !UPDATE_META.includes(k) && !(UPDATE_FIELDS as readonly string[]).includes(k)) throw new WorkRefused(`${notUpdatable(k)} Nothing was written.`, "field-refused")
  }
  const r = parseRef(typeof o.ref === "string" ? o.ref : "", { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  const out: CheckedUpdate = { ref: r.ref, skillVersion: skillVersionOf(o.skill_version), assistant: assistantOf(o.assistant, true)! }
  if (!UPDATE_FIELDS.some((f) => o[f] !== undefined)) throw new WorkRefused(`Give at least one field to change: ${UPDATE_FIELDS.join(", ")}. Nothing was written.`, "bad-input")
  if (o.due_date !== undefined) out.due_date = dueDateOf(o.due_date, now)
  if (o.status !== undefined) {
    if (o.status === "completed") throw new WorkRefused("update_task never completes a task: close it with close_task and a note. Nothing was written.", "use-close-task")
    if (isDeferral(o.status)) throw new WorkRefused(`${NO_DEFERRAL} Nothing was written.`, "no-deferral")
    if (typeof o.status !== "string" || !(UPDATE_STATUSES as readonly string[]).includes(o.status)) throw new WorkRefused(`status is one of ${UPDATE_STATUSES.join(", ")}.`, "bad-input")
    out.status = o.status as CheckedUpdate["status"]
  }
  if (o.priority !== undefined) {
    if (typeof o.priority !== "string" || !(TASK_PRIORITIES as readonly string[]).includes(o.priority)) throw new WorkRefused(`priority is one of ${TASK_PRIORITIES.join(", ")}.`, "bad-input")
    out.priority = o.priority as CheckedUpdate["priority"]
  }
  if (o.title !== undefined) out.title = text(o.title, "title", 140, { min: 3, oneLine: true })
  if (o.description !== undefined) {
    out.description = o.description === "" ? "" : text(o.description, "description", 4000)
    if (typeof o.description_hash !== "string" || !/^[a-f0-9]{64}$/.test(o.description_hash)) {
      throw new WorkRefused("A new description replaces the whole text, so it needs the description_hash my_open_tasks returned when you read the task with ref. Read it whole first. Nothing was written.", "description-hash-required")
    }
    out.descriptionHash = o.description_hash
  } else if (o.description_hash !== undefined) {
    throw new WorkRefused("description_hash goes with description.", "bad-input")
  }
  if (o.web_links !== undefined) out.web_links = checkWebLinks(o.web_links)
  if (o.opportunity !== undefined) {
    if (o.opportunity === "") out.opportunity = ""
    else {
      const opp = parseRef(typeof o.opportunity === "string" ? o.opportunity : "", { strict: true })
      if (!opp || opp.type !== "OPP") throw new WorkRefused("opportunity is an opportunity's reference, e.g. OPP-1045, or \"\" to remove the link.", "bad-input")
      out.opportunity = opp.ref
    }
  }
  if (o.brand !== undefined) {
    if (typeof o.brand !== "string" || !TASK_BRANDS.includes(o.brand)) throw new WorkRefused(`brand is one of ${TASK_BRANDS.join(", ")}.`, "bad-input")
    out.brand = o.brand
  }
  if (o.next_owner !== undefined) out.next_owner = o.next_owner
  if (o.note !== undefined) out.note = text(o.note, "note", NOTE_MAX, { min: 3 })
  return out
}

/** The fields a checked update changes, as the caller named them. */
export const updatedFields = (c: CheckedUpdate): UpdateField[] => UPDATE_FIELDS.filter((f) => c[f] !== undefined)

/**
 * Why the caller may not make this update to this task, or null. Read again inside the transaction. Own rows only
 * (review M8); a security-check row takes next_owner and nothing else (review H1); a closed row changes only by being
 * reopened, with a note, and never when its reply was sent (review H4).
 */
export function updateRefusal(task: Record<string, unknown> | null, c: CheckedUpdate, who: Closer): WorkRefused | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (!isOwnTask(task, who)) return new WorkRefused("That task is not yours: update_task changes only your own tasks. Nothing was written.", "not-yours")
  if (parseRef(task.ref)?.ref !== c.ref) return new WorkRefused("That task's reference changed since. Read it again. Nothing was written.", "not-found")
  if (String(task.source ?? "") === SECURITY_SOURCE && updatedFields(c).some((f) => f !== "next_owner")) {
    return new WorkRefused("A security-check row is the security check's: it raises and closes it. Only next_owner may be set on it. Nothing was written.", "security-row")
  }
  if (task.status === "completed") {
    if (!c.status) return new WorkRefused("That task is closed. To reopen it, give a status and a note saying why; otherwise create a follow-up task. Nothing was written.", "closed")
    if (task.sent && typeof task.sent === "object") return new WorkRefused("That task's reply was sent, so it is never reopened (its saved draft would show as ready again). Create a follow-up task instead. Nothing was written.", "sent")
    if (!c.note) return new WorkRefused("Reopening a task needs a note saying why. Nothing was written.", "note-required")
  }
  return null
}

/** The comment an update's note becomes on the task, in the CRM's TaskComment shape, worded as what happened. */
export function updateNoteComment(note: string, what: "reopened" | "progress", who: { name: string; email: string }, id: string, now: string, assistant?: string) {
  const prefix = what === "reopened" ? "Reopened" : "Progress"
  return { id, content: `${prefix}: ${note}`, author_name: who.name, author_email: who.email, created_at: now, ...(assistant ? { assistant } : {}) }
}

export interface UndoEditInput {
  edit_id: string
  skill_version: string
  assistant: string
}

/** undo_task_edit's input, checked. Only a connector edit's id (lib/ask/edits.ts) is taken. Throws WorkRefused. */
export function checkUndo(i: UndoEditInput, isConnectorEditId: (id: string) => boolean): { editId: string; skillVersion: string; assistant: AssistantId } {
  const id = typeof i?.edit_id === "string" ? i.edit_id.trim() : ""
  if (!isConnectorEditId(id)) throw new WorkRefused("edit_id is the edit_id update_task or hand_task_to_teammate returned. Nothing was undone.", "bad-input")
  return { editId: id, skillVersion: skillVersionOf(i.skill_version), assistant: assistantOf(i.assistant, true)! }
}

export interface HandOffInput {
  ref: string
  to: string
  founder_approval: string
  skill_version: string
  assistant: string
}

export interface CheckedHandOff {
  ref: string
  to: string
  approval: string
  skillVersion: string
  assistant: AssistantId
}

/** hand_task_to_teammate's input, checked. Throws WorkRefused. */
export function checkHandOff(i: HandOffInput): CheckedHandOff {
  const r = parseRef(typeof i?.ref === "string" ? i.ref : "", { strict: true })
  if (!r || r.type !== "TSK") throw new WorkRefused("ref is a task reference, e.g. TSK-142.", "bad-input")
  return {
    ref: r.ref,
    to: text(i.to, "to", 80, { min: 2, oneLine: true }),
    approval: text(i.founder_approval, "founder_approval", 500, { min: 2 }),
    skillVersion: skillVersionOf(i.skill_version),
    assistant: assistantOf(i.assistant, true)!,
  }
}

/**
 * Why this row may not be handed to a teammate, or null: the founder's own, open, and not one of his To do's own rows,
 * Polí's, the security check's or the skill scout's (FOUNDER_TODO_SOURCES: those stay on his To do; review H1).
 */
export function handRefusal(task: Record<string, unknown> | null, who: Closer): WorkRefused | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (!isOwnTask(task, who)) return new WorkRefused("That task is not yours to hand on. Nothing was written.", "not-yours")
  const source = String(task.source ?? "")
  if (FOUNDER_TODO_SOURCES.includes(source)) return new WorkRefused("A Polí, security-check or skill scout row stays on the founder's To do: it is never handed to a teammate. Nothing was written.", "founder-row")
  if (!isOpenTask(task.status)) return new WorkRefused("That task is not open. Nothing was written.", "closed")
  return null
}

/** The comment a hand-off writes: worded as what it is, a quote the assistant gives, not proof he typed it (plan 2c). */
export function handComment(to: string, quote: string, who: { name: string; email: string }, id: string, now: string, assistant?: string) {
  return { id, content: `Handed to ${to}. The assistant quotes the founder's approval: "${quote}"`, author_name: who.name, author_email: who.email, created_at: now, ...(assistant ? { assistant } : {}) }
}

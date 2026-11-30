/**
 * The 434 connector's working tools (434 build sequence V1 item 4, Polí slice 2; plan 2026-11-19, decisions 1, 3 and 8;
 * slice-2 plan approved by the founder 2026-11-30, "approve"). The person's own assistant (Claude or ChatGPT, on its
 * subscription) runs the Chief of Staff true-up and reply drafts, and writes back through these:
 *
 *  - `my_open_tasks`: the caller's own open CRM tasks, so the true-up never raises a second task for a record that has
 *    one, and "respond to TSK-142" can find its task;
 *  - `create_task`: one CRM task assigned to the caller, `source: "connector"`, with its short reference;
 *  - `save_draft`: a reply draft saved on one of the caller's own open tasks. It is shown on To do with Copy, and the
 *    person sends it from their own mail. No tool sends, posts or touches money.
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
import { POLI_SKILL, CONNECTOR_SOURCE } from "../agent/poli"

/** The skill whose grant offers the working tools. */
export const WORK_SKILL = POLI_SKILL
/** The plan's per-person write limit, an hour. */
export const WRITES_PER_HOUR = 60
export const HOUR_MS = 60 * 60 * 1000
/** The objectives the connector's ledger tasks carry; the rate limit counts these. */
export const CREATE_OBJECTIVE = "connector-create-task"
export const DRAFT_OBJECTIVE = "connector-save-draft"
export const CONNECTOR_OBJECTIVES = [CREATE_OBJECTIVE, DRAFT_OBJECTIVE] as const
/** At most this many of the caller's open tasks are listed. */
export const OPEN_TASKS_LIMIT = 100
/** A saved draft keeps at most this many earlier versions. */
export const DRAFT_REVISIONS_KEPT = 5

export const TASK_PRIORITIES = ["low", "medium", "high", "urgent"] as const
/** The CRM's stored brand values (types/crm-types.ts Brand). */
export const TASK_BRANDS = ["434 Media", "Vemos Vamos", "DEVSA", "Digital Canvas", "TXMX Boxing"] as const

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

/** The skill version the caller loaded (decision 8), as stored: `chief-of-staff@1.3.0`. */
export function skillVersionOf(v: unknown): string {
  const s = typeof v === "string" ? v.trim().replace(new RegExp(`^${WORK_SKILL}@`), "") : ""
  if (!VERSION.test(s)) throw new WorkRefused("skill_version is the chief-of-staff version you loaded, e.g. 1.3.0.", "bad-input")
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
  brand?: (typeof TASK_BRANDS)[number]
  skillVersion: string
  /** sha256 of the caller's actor and the item's key, so one key in two people's hands is two keys. */
  sourceKeyHash?: string
}

/** create_task's input, checked. Throws WorkRefused. */
export function checkCreate(i: CreateTaskInput, actor: string): CheckedCreate {
  const out: CheckedCreate = {
    title: text(i.title, "title", 140, { min: 3, oneLine: true }),
    description: i.description === undefined || i.description === "" ? "" : text(i.description, "description", 4000),
    priority: "medium",
    skillVersion: skillVersionOf(i.skill_version),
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
    if (!(TASK_BRANDS as readonly string[]).includes(i.brand)) throw new WorkRefused(`brand is one of ${TASK_BRANDS.join(", ")}.`, "bad-input")
    out.brand = i.brand as CheckedCreate["brand"]
  }
  if (i.source_key !== undefined && i.source_key !== "") out.sourceKeyHash = sha256(`${actor}\n${text(i.source_key, "source_key", 300, { oneLine: true })}`)
  return out
}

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
    connector: { by: who.actor, skill_version: c.skillVersion, ...(c.sourceKeyHash ? { source_key: c.sourceKeyHash } : {}) },
    created_at: now,
    updated_at: now,
  }
}

export interface SaveDraftInput {
  ref: string
  body: string
  subject?: string
  skill_version: string
}

export interface CheckedDraft {
  ref: string
  subject: string
  body: string
  skillVersion: string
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
  }
}

export interface ReplyDraft {
  subject: string
  body: string
  skill_version: string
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
  return { subject: d.subject, body: d.body, skill_version: d.skillVersion, by: actor, saved_at: now, hash: draftHash(d.subject, d.body), ...(previous.length ? { previous } : {}) }
}

/** Why a task may not take the caller's draft, or null when it may. */
export function draftRefusal(task: Record<string, unknown> | null, assignee: string): WorkRefused | null {
  if (!task) return new WorkRefused("No task has that reference.", "not-found")
  if (String(task.assigned_to ?? "").trim().toLowerCase() !== assignee.trim().toLowerCase()) return new WorkRefused("That task is not assigned to you. A draft is saved only on your own task.", "not-yours")
  if (!OPEN(task.status)) return new WorkRefused("That task is closed.", "closed")
  return null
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
}

/** The caller's open tasks, oldest due first. Only rows assigned to them; a `ref` narrows to one. */
export function openTaskRows(docs: { id: string; data: Record<string, unknown> }[], assignee: string, ref?: string): OpenTaskRow[] {
  const want = ref ? parseRef(ref)?.ref ?? "\u0000" : null
  const a = assignee.trim().toLowerCase()
  const s = (v: unknown) => (typeof v === "string" ? v : null)
  return docs
    .filter(({ data }) => String(data.assigned_to ?? "").trim().toLowerCase() === a && OPEN(data.status))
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
    }))
    .sort((x, y) => (x.due_date ?? "9999").localeCompare(y.due_date ?? "9999") || (x.ref ?? "").localeCompare(y.ref ?? ""))
    .slice(0, OPEN_TASKS_LIMIT)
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

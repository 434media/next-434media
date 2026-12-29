/**
 * The To do rule, in one place (TSK-184; founder, 2026-12-28: "ROWS ARE OPEN OR CLOSED, THEY HAVE AN OWNER, THEY HAVE A
 * DATE, THEY HAVE A STATUS, PERIOD!", and "there should be NO ROW without an owner, that should be a rule"):
 *
 *  1. There is no "deferred". Nothing offers it or accepts it: the row stays open with the date it comes back.
 *  2. Only a `completed` row is closed. Any other status, an unknown one included, is open and is listed.
 *  3. A new row has a due date, and a save cannot empty one.
 *  4. A row has an owner: saved without one it is the founder's (lib/agent/poli-server.ts readFounderAssignee, never a
 *     typed name), and a save cannot empty it.
 *
 * It is about To do rows (`crm_tasks`). Opportunities, leads and the cohort board may still have no owner. Pure, and safe
 * in the browser: the task drawer, the tasks route, the 434 connector, Slack and Ask all ask these functions, so they
 * agree and refuse in the same words.
 */

/** Whether a task is open. The only test for it; no file keeps its own list of closed statuses. */
export const isOpenTask = (status: unknown): boolean => status !== "completed"

/**
 * The most open rows one list reads (lib/agent/poli-server.ts readOpenDocs). Closed rows never count toward it, and a list
 * that stops at it says so (TSK-188): no open row is left out without a word.
 */
export const OPEN_READ_LIMIT = 2000

/** What To do says when the open rows were not all read. */
export const OPEN_ROWS_CUT = `To do read the first ${OPEN_READ_LIMIT.toLocaleString("en-US")} open tasks and there are more, so a row may be missing here. The Tasks page lists them all.`

/** What To do says when the drafts, and Polí's and the security check's rows with them, could not be read. */
export const WAITING_UNREAD = "Your drafts, and Polí's and the security check's rows, could not be read just now, so some may be missing here. Reload to try again."

/** Every notice To do has, each once: when two reads fail together, one never hides the other (TSK-188). */
export const todoNotice = (...notices: (string | undefined)[]): string | undefined => [...new Set(notices.filter(Boolean))].join(" ") || undefined

const blank = (v: unknown): boolean => v === null || v === undefined || (typeof v === "string" && !v.trim())

/** Whether a status asks for the deferral that is gone, however it is typed. */
export const isDeferral = (status: unknown): boolean => typeof status === "string" && status.trim().toLowerCase() === "deferred"

/** Whether `assigned_to` names someone. "Unassigned" is how the drawer used to store nobody. */
export const hasOwner = (v: unknown): v is string => typeof v === "string" && !blank(v) && v.trim().toLowerCase() !== "unassigned"

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** Whether this is a day the calendar has, as YYYY-MM-DD (2026-02-30 is not). */
export function isRealDay(v: unknown): v is string {
  if (typeof v !== "string" || !DAY.test(v)) return false
  const d = new Date(`${v}T00:00:00Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v
}

/** Whether a task's due date is a real day. Some old rows hold a full timestamp: its day is what counts. */
export const hasDueDate = (v: unknown): boolean => typeof v === "string" && isRealDay(v.slice(0, 10)) && (v.length === 10 || v[10] === "T")

const CENTRAL_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" })

/** The day it is in San Antonio at `now`, as YYYY-MM-DD. */
export const centralDay = (now: string | Date): string => CENTRAL_DAY.format(new Date(now))

/**
 * The next business day after `now`, as YYYY-MM-DD: the date for a row code raises to ask a person something. The day is
 * San Antonio's (America/Chicago), not the server's: at 11 PM there it is already tomorrow in UTC. It skips Saturday and
 * Sunday only. There is no holiday list, so a row can fall due on a holiday. Outreach has its own count of business days
 * (addBusinessDays, lib/outreach-sequence.ts), which goes by the server's clock and does not suit a To do row.
 */
export function nextBusinessDay(now: string | Date): string {
  // From here on it is a calendar day held at midnight UTC, so a clock change cannot move it.
  const d = new Date(`${centralDay(now)}T00:00:00Z`)
  do d.setUTCDate(d.getUTCDate() + 1)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6)
  return d.toISOString().slice(0, 10)
}

export const NO_DEFERRAL = 'There is no "deferred" status. Keep the task open and set its due date to the day it comes back.'
export const DATE_MISSING = "The due date is missing. Every task has one: give the day it is due."
export const DATE_EMPTIED = "The due date cannot be emptied. Every task has one: give the new date instead."
export const DATE_INVALID = "The due date must be a real day, as YYYY-MM-DD."
export const OWNER_MISSING = "The owner is missing. Every task has one: pick who it belongs to."
export const OWNER_EMPTIED = "The owner cannot be emptied. Every task has one: pick the new owner instead."
export const STATUS_EMPTIED = "The status cannot be emptied. A task is open or completed."

type TaskFields = { status?: unknown; due_date?: unknown; assigned_to?: unknown }

/**
 * Why a new row cannot be saved as given, or null. The owner is not asked for here: where a person types, a row without
 * one goes to the founder before it is written.
 */
export function newTaskProblem(t: TaskFields): string | null {
  if (isDeferral(t.status)) return NO_DEFERRAL
  if (blank(t.due_date)) return DATE_MISSING
  return hasDueDate(t.due_date) ? null : DATE_INVALID
}

/** Why a save of these fields breaks the rule, or null. Only the fields it carries: an absent one is not changed. */
export function savedTaskProblem(fields: TaskFields): string | null {
  if (fields.status !== undefined) {
    if (isDeferral(fields.status)) return NO_DEFERRAL
    if (blank(fields.status)) return STATUS_EMPTIED
  }
  if (fields.due_date !== undefined) {
    if (blank(fields.due_date)) return DATE_EMPTIED
    if (!hasDueDate(fields.due_date)) return DATE_INVALID
  }
  if (fields.assigned_to !== undefined && !hasOwner(fields.assigned_to)) return OWNER_EMPTIED
  return null
}

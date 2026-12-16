/**
 * The founder's To do rows are his alone (TSK-113; founder, 2026-12-14: "make sure that only I am able to see my tasks
 * and not anyone with access to the MCP/CRM that ask to see open tasks"). Pure: which rows are his, and who may see or
 * change one. His keys (his addresses and roster name) are read by lib/founder-rows-server.ts.
 *
 * A row is his when it is assigned to him, or when it is one of his To do's own rows (Polí's, the security check's, the
 * skill scout's), whatever its assignee: those rows stay on his To do and are never handed on (lib/connector-434/work.ts
 * handRefusal).
 *
 * Only he sees his rows: not admins, not super admins. Two exceptions:
 *  - the teammate who created the row keeps it (founder, 2026-12-15: "If someone opens a task, they should also be able
 *    to edit, close, reassign and delete. It is their task. Just because they need something from me, does not mean I
 *    need to take complete ownership over their work."). Never a Polí, security or Scout row, never one he created,
 *    never one whose creator cannot be established (isRowCreator);
 *  - a viewer named as the row's next owner (a person next owner whose name is the viewer's roster name).
 * Writes follow reads: whoever may not see a row may not change, close, note or draft against it, and every refusal
 * reads as "not found", so it says nothing about the row.
 */
import { POLI_SOURCE, SCOUT_SOURCE, SECURITY_SOURCE } from "./agent/poli"
import { nameKey, normalizeNextOwner } from "./next-owner"

/**
 * The founder's To do rows by source, whatever their assignee: Polí's and the security check's (lib/agent/review-server.ts
 * readPoliRows reads them by source), and the skill scout's proposals (lib/agent/scout.ts; V1 item 5, slice 2), which
 * wait on his decision in their own drawer. They are his, so my_open_tasks lists them for him and for no one else.
 */
export const FOUNDER_TODO_SOURCES: readonly string[] = [POLI_SOURCE, SECURITY_SOURCE, SCOUT_SOURCE]

/** The names a row assigned to the founder carries: his addresses and roster names, compared as `nameKey`. */
export interface FounderRowKeys {
  assignees: readonly string[]
}

/** Thrown when the founder's rows cannot be told apart: no founder address, or his roster record unreadable. */
export class FounderRowsUnknown extends Error {}

/** His keys, from the founder setting's addresses and the names his roster records carry. No address: refused. */
export function founderRowKeys(emails: readonly string[], rosterNames: readonly string[]): FounderRowKeys {
  const addresses = emails.map((e) => nameKey(e)).filter(Boolean)
  if (!addresses.length) throw new FounderRowsUnknown("The founder setting holds no address, so his rows cannot be told apart.")
  return { assignees: [...new Set([...addresses, ...rosterNames.map((n) => nameKey(n)).filter(Boolean)])] }
}

/** Whether a stored task is one of the founder's rows. */
export function isFounderRow(row: Record<string, unknown>, keys: FounderRowKeys): boolean {
  if (FOUNDER_TODO_SOURCES.includes(String(row.source ?? ""))) return true
  const to = typeof row.assigned_to === "string" ? nameKey(row.assigned_to) : ""
  return to !== "" && keys.assignees.includes(to)
}

/**
 * Who is looking. The founder sees every row and needs no keys. Anyone else carries his keys, their own roster name
 * (how a person next owner is named) and their sign-in address: the two a row's creator is matched by.
 */
export type TaskViewer = { founder: true } | { founder: false; name: string | null; email?: string | null; keys: FounderRowKeys }

/**
 * Who created a row, as a `nameKey`, or null when that cannot be established. `created_by` is the field: the admin's
 * create writes the creator's name or address there, and no save may rewrite it (TASK_SYSTEM_FIELDS). `assigned_by` is
 * not used: any task save may change it. "Unknown" is what the create writes when it has neither, so it is no creator.
 */
export function rowCreatorKey(row: Record<string, unknown>): string | null {
  const key = typeof row.created_by === "string" ? nameKey(row.created_by) : ""
  return key && key !== "unknown" ? key : null
}

/** The `created_by` a create stamps: the creator's roster name, or their sign-in address when they have none. */
export function creatorStamp(email: string, rosterName: string | null | undefined): string {
  const name = typeof rosterName === "string" ? rosterName.trim() : ""
  return name || email
}

/**
 * Whether this viewer created the row and so keeps every right on it, his row or not: see, edit, note, close, reopen,
 * reassign and delete (founder, 2026-12-15). Matched by their roster name or address, ignoring case and spacing, as
 * his keys are. Never for a Polí, security or Scout row, whatever it names as its creator; never for a row he created himself;
 * never when the row names no creator or the viewer has no name and no address. The founder needs none of this.
 */
export function isRowCreator(row: Record<string, unknown>, viewer: TaskViewer): boolean {
  if (viewer.founder) return false
  if (FOUNDER_TODO_SOURCES.includes(String(row.source ?? ""))) return false
  const by = rowCreatorKey(row)
  if (!by || viewer.keys.assignees.includes(by)) return false
  return [viewer.name, viewer.email].some((v) => typeof v === "string" && nameKey(v) !== "" && nameKey(v) === by)
}

/** Whether `name` is the row's named next owner: a person next owner by that name. */
export function isNamedNextOwner(row: Record<string, unknown>, name: string | null | undefined): boolean {
  const key = name ? nameKey(name) : ""
  if (!key) return false
  const next = normalizeNextOwner(row.next_owner)
  return next?.kind === "person" && !!next.name && nameKey(next.name) === key
}

/**
 * Whether this is one of his rows that the viewer created: it stays theirs, so every owner's check that gates a reassign,
 * a delete, a close or an update counts them as its owner (founder, 2026-12-15).
 */
export function createdHisRow(row: Record<string, unknown>, viewer: TaskViewer): boolean {
  return !viewer.founder && isFounderRow(row, viewer.keys) && isRowCreator(row, viewer)
}

/**
 * Whether the viewer may see this row, and so change it: anyone's row but his; his to him, to the teammate who created
 * it and to his named next owner.
 */
export function maySeeTask(row: Record<string, unknown>, viewer: TaskViewer): boolean {
  if (viewer.founder) return true
  if (!isFounderRow(row, viewer.keys)) return true
  return isRowCreator(row, viewer) || isNamedNextOwner(row, viewer.name)
}

/** The rows the viewer may see, in their order. */
export function visibleTasks<T extends object>(rows: readonly T[], viewer: TaskViewer): T[] {
  return viewer.founder ? [...rows] : rows.filter((r) => maySeeTask(r as Record<string, unknown>, viewer))
}

/**
 * The founder's To do rows are his alone (TSK-113; founder, 2026-12-14: "make sure that only I am able to see my tasks
 * and not anyone with access to the MCP/CRM that ask to see open tasks"). Pure: which rows are his, and who may see or
 * change one. His keys (his addresses and roster name) are read by lib/founder-rows-server.ts.
 *
 * A row is his when it is assigned to him, or when it is one of his To do's own rows (Polí's, the security check's),
 * whatever its assignee: those rows stay on his To do and are never handed on (lib/connector-434/work.ts handRefusal).
 *
 * Only he sees his rows: not admins, not super admins. The one exception is a viewer named as the row's next owner
 * (a person next owner whose name is the viewer's roster name). Writes follow reads: whoever may not see a row may not
 * change, close, note or draft against it, and every refusal reads as "not found", so it says nothing about the row.
 */
import { POLI_SOURCE, SECURITY_SOURCE } from "./agent/poli"
import { nameKey, normalizeNextOwner } from "./next-owner"

/**
 * The founder's To do rows that carry no assignee: Polí's and the security check's (lib/agent/review-server.ts
 * readPoliRows reads them by source). They are his, so my_open_tasks lists them for him and for no one else.
 */
export const FOUNDER_TODO_SOURCES: readonly string[] = [POLI_SOURCE, SECURITY_SOURCE]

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
 * Who is looking. The founder sees every row and needs no keys. Anyone else carries his keys and their own roster name,
 * which is how a person next owner is named.
 */
export type TaskViewer = { founder: true } | { founder: false; name: string | null; keys: FounderRowKeys }

/** Whether `name` is the row's named next owner: a person next owner by that name. */
export function isNamedNextOwner(row: Record<string, unknown>, name: string | null | undefined): boolean {
  const key = name ? nameKey(name) : ""
  if (!key) return false
  const next = normalizeNextOwner(row.next_owner)
  return next?.kind === "person" && !!next.name && nameKey(next.name) === key
}

/** Whether the viewer may see this row, and so change it: anyone's row but his; his to him and his named next owner. */
export function maySeeTask(row: Record<string, unknown>, viewer: TaskViewer): boolean {
  if (viewer.founder) return true
  if (!isFounderRow(row, viewer.keys)) return true
  return isNamedNextOwner(row, viewer.name)
}

/** The rows the viewer may see, in their order. */
export function visibleTasks<T extends object>(rows: readonly T[], viewer: TaskViewer): T[] {
  return viewer.founder ? [...rows] : rows.filter((r) => maySeeTask(r as Record<string, unknown>, viewer))
}

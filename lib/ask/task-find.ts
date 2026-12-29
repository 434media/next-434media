/**
 * Ask's task lookups, pure (lib/ask/server.ts find and resolveRef read the tasks; this decides what is returned). A
 * founder's row is not there for anyone but its creator and his named next owner (TSK-113; lib/founder-rows.ts): a search by
 * words leaves it out, and a reference to it reads as no task.
 */
import { maySeeTask, visibleTasks, type TaskViewer } from "../founder-rows"
import { isOpenTask } from "../task-rule"

/** The fields a found task is returned with. */
export interface FoundTask {
  id: string
  ref?: string
  title?: string
  assigned_to?: string
  status?: string
  due_date: string | null
}

type StoredTask = { id: string; ref?: string; title?: string; assigned_to?: string; status?: string; due_date?: string | null; client_name?: string }

const has = (q: string, ...fields: unknown[]) => fields.some((f) => typeof f === "string" && f.toLowerCase().includes(q))
const asFound = (t: StoredTask): FoundTask => ({ id: t.id, ref: t.ref, title: t.title, assigned_to: t.assigned_to, status: t.status, due_date: t.due_date || null })

/**
 * The tasks whose title, assignee or client holds `query` (lower-cased), as this viewer may see them, at most `limit`. Open
 * ones come first, so a closed one never takes an open one's place, and `tasks_note` says how many open ones did not fit
 * (TSK-188).
 */
export function tasksMatching<T extends StoredTask>(tasks: readonly T[], query: string, viewer: TaskViewer, limit: number): { tasks: FoundTask[]; tasks_note?: string } {
  const q = query.trim().toLowerCase()
  const matched = visibleTasks(tasks, viewer).filter((t) => has(q, t.title, t.assigned_to, t.client_name))
  const open = matched.filter((t) => isOpenTask(t.status))
  const found = [...open, ...matched.filter((t) => !isOpenTask(t.status))].slice(0, limit).map(asFound)
  const left = open.length - limit
  return { tasks: found, ...(left > 0 ? { tasks_note: `${left} more open ${left === 1 ? "task matches" : "tasks match"} and ${left === 1 ? "is" : "are"} not listed here. Say so; the Tasks page (/admin/todo) lists every one, and a longer query narrows this list.` } : {}) }
}

/** The task a reference named, when this viewer may see it; otherwise none. */
export function taskByRefFor<T extends StoredTask>(task: T | null, viewer: TaskViewer): T | null {
  return task && maySeeTask(task as unknown as Record<string, unknown>, viewer) ? task : null
}

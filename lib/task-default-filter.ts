import { isOpenTask } from "./task-rule"

/**
 * The All tasks board's starting assignee filter. It starts on the viewer's own tasks, as the Opportunities tab did,
 * but only when they have an open one. Otherwise the board would open on "0 of N" while the assignee menu read
 * "All assignees", because the menu lists only names that hold a task (founder's preview test, 2026-12-08).
 */
type AssignedTask = {
  status?: string | null
  assigned_to?: string | null
  secondary_assigned_to?: string | string[] | null
}

// Exact, as the board's own assignee filter (TasksView) matches: a name it would not show must not be chosen here.
const same = (a: unknown, b: string) => typeof a === "string" && a.trim() === b.trim()

export function isAssignedTo(task: AssignedTask, name: string): boolean {
  if (same(task.assigned_to, name)) return true
  const secondary = task.secondary_assigned_to
  return Array.isArray(secondary) ? secondary.some((s) => same(s, name)) : same(secondary, name)
}

/** The viewer's roster name when they have an open task, else "all". */
export function defaultAssigneeFilter(tasks: AssignedTask[], viewerName: string | null | undefined): string {
  if (!viewerName?.trim()) return "all"
  const name = viewerName.trim()
  return tasks.some((t) => isOpenTask(t.status) && isAssignedTo(t, name)) ? name : "all"
}

// Mine on To do (founder, 2026-12-08: "Approve"; To do = one work area): the signed-in person's open `crm_tasks` rows,
// whoever opened them. A view over the one task store, never a store of its own; the pure part is
// lib/core-model/waiting.ts assignedTaskRows, tested without Firestore.

import { OPEN_ROWS_CUT } from "../task-rule"
import { assignedTaskRows, type AssignedTaskRow } from "./waiting"

/**
 * The viewer's open tasks, by their roster name and their email. Empty before the unified-tasks migration. Read from every
 * open row (lib/agent/poli-server.ts readOpenDocs), so their closed ones take no room; `notice` when some were not read
 * (TSK-188). `viewer.founder` decides whether a private Person named as a next owner is shown by name (lib/next-owner.ts).
 */
export async function readAssignedTasks(email: string, now = new Date(), viewer: { founder?: boolean } = {}): Promise<{ assignee: string | null; tasks: AssignedTaskRow[]; notice?: string }> {
  const [{ readRosterEntry }, { isTaskMigrationCompleted }, { readOpenDocs, toIso }] = await Promise.all([
    import("../connector-434/permissions"),
    import("../firestore-crm"),
    import("../agent/poli-server"),
  ])
  if (!(await isTaskMigrationCompleted())) return { assignee: null, tasks: [] }
  const roster = await readRosterEntry(email)
  const name = typeof roster?.record.name === "string" ? roster.record.name.trim() : ""
  const { docs: open, capped } = await readOpenDocs()
  // Tasks store the assignee's roster name as written; a few older ones hold the email. assignedTaskRows matches both.
  const docs = open.map((d) => ({ ...d, createdAt: toIso(d.data.created_at) }))
  const today = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" })
  const tasks = assignedTaskRows(docs, { name, email }, new Set(), today, { founder: viewer.founder === true })
  return { assignee: name || null, tasks, ...(capped ? { notice: OPEN_ROWS_CUT } : {}) }
}

// Mine on To do (founder, 2026-12-08: "Approve"; To do = one work area): the signed-in person's open `crm_tasks` rows,
// whoever opened them. A view over the one task store, never a store of its own; the pure part is
// lib/core-model/waiting.ts assignedTaskRows, tested without Firestore.

import { assignedTaskRows, type AssignedTaskRow } from "./waiting"

/**
 * The viewer's open tasks, by their roster name and their email. Empty before the unified-tasks migration.
 *
 * The read has no limit, so no open row is ever left off (TSK-188). It had one of 500 that counted closed rows too: the
 * store filters by who a row belongs to, and which rows are open is worked out after the read.
 */
/** `viewer.founder` decides whether a private Person named as a next owner is shown by name (lib/next-owner.ts). */
export async function readAssignedTasks(email: string, now = new Date(), viewer: { founder?: boolean } = {}): Promise<{ assignee: string | null; tasks: AssignedTaskRow[] }> {
  const [{ getDb }, { readRosterEntry }, { isTaskMigrationCompleted }, { toIso }] = await Promise.all([
    import("../firebase-admin"),
    import("../connector-434/permissions"),
    import("../firestore-crm"),
    import("../agent/poli-server"),
  ])
  if (!(await isTaskMigrationCompleted())) return { assignee: null, tasks: [] }
  const roster = await readRosterEntry(email)
  const name = typeof roster?.record.name === "string" ? roster.record.name.trim() : ""
  // Tasks store the assignee's roster name as written; a few older ones hold the email. Both, as stored.
  const keys = [...new Set([name, email, email.toLowerCase()].filter(Boolean))]
  const snap = await getDb().collection("crm_tasks").where("assigned_to", "in", keys).get()
  const docs = snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown>, createdAt: toIso(d.data().created_at) }))
  const today = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" })
  return { assignee: name || null, tasks: assignedTaskRows(docs, { name, email }, new Set(), today, { founder: viewer.founder === true }) }
}

/**
 * Polí slice 4b: the pilot's open tasks move into the CRM's To do (plan v2 §3; founder, 2026-12-05, "approved, 12-21").
 *
 * Pure mapping, no I/O. The pilot (`cos-crm-pilot`, a fork of this CRM) keeps its tasks in `crm_tasks` in the same
 * shape as ours; a note Polí recorded there is already a comment on the task (the pilot's `human_task_agent_notes` is
 * only that note's idempotency ledger), so the comments carry the notes across. The reads and the one transaction per
 * run are lib/pilot-migration-server.ts; the read-only reader is lib/pilot-migration-source.ts.
 *
 *  - Open is any status but `completed` (closed) and `deferred` (the pilot's cancelled), and not archived. Closed and
 *    cancelled tasks are counted, never created.
 *  - The assignee and the requester are resolved against the roster (`crm_team_members`) by address, then full name,
 *    then a first name only one person has. A task whose assignee resolves to nobody is `unmapped` and not written.
 *  - Each migrated task is `crm_tasks/pilot_<pilot id>`, `source: "pilot-migration"`, `pilot_task_id`, and gets its
 *    TSK reference in the create transaction. A second run finds the document and writes nothing for it.
 *  - Rollback puts away only migrated tasks nobody has touched since: `updated_at` still equals `migrated_at`.
 */
import { createHash } from "node:crypto"
import { isOpenTask } from "./task-rule"

export const MIGRATION_SOURCE = "pilot-migration"
/** Firestore allows 500 writes in a transaction; each task is one, with the counter and the ledger on top. */
export const MAX_PER_RUN = 150
export const PILOT_ID = /^[A-Za-z0-9_-]{1,128}$/

export interface PilotTask {
  id: string
  /** The pilot's document, with its timestamps already turned into ISO strings. */
  data: Record<string, unknown>
}

export interface RosterPerson {
  id: string
  name: string
  email: string
}

export interface MainTask {
  id: string
  data: Record<string, unknown>
}

export type PilotState = "open" | "closed" | "cancelled" | "archived"

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined)

export function pilotState(data: Record<string, unknown>): PilotState {
  if (data.is_archived === true) return "archived"
  if (data.status === "completed") return "closed"
  if (data.status === "deferred") return "cancelled"
  return "open"
}

export const migratedDocId = (pilotId: string) => `pilot_${pilotId}`

/** The roster person a pilot name or address names, or null. A first name two people share names nobody. */
export function resolvePerson(raw: unknown, roster: RosterPerson[]): RosterPerson | null {
  const v = str(raw)?.toLowerCase()
  if (!v) return null
  const byEmail = roster.filter((p) => p.email.toLowerCase() === v)
  if (byEmail.length === 1) return byEmail[0]
  const byName = roster.filter((p) => p.name.trim().toLowerCase() === v)
  if (byName.length === 1) return byName[0]
  const first = v.split(/\s+/)[0]
  const byFirst = roster.filter((p) => p.name.trim().toLowerCase().split(/\s+/)[0] === first)
  return byFirst.length === 1 ? byFirst[0] : null
}

const STATUSES = new Set(["not_started", "in_progress", "blocked"])
const PRIORITIES = new Set(["low", "medium", "high", "urgent"])
const DAY = /^\d{4}-\d{2}-\d{2}/

/** The pilot's comments (its notes among them), kept with author and time; anything malformed is left out. */
export function mapComments(raw: unknown): Record<string, string>[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((c, i) => {
    if (!c || typeof c !== "object") return []
    const o = c as Record<string, unknown>
    const content = str(o.content)
    if (!content) return []
    return [{
      id: str(o.id) ?? `pilot_comment_${i}`,
      content,
      author_name: str(o.author_name) ?? "Pilot",
      author_email: str(o.author_email) ?? "",
      created_at: str(o.created_at) ?? "",
    }]
  })
}

/** The CRM task a pilot task becomes. `ref` is taken by the caller inside the create transaction. */
export function mapPilotTask(task: PilotTask, assignee: RosterPerson, requester: RosterPerson | null, ref: string, now: string): Record<string, unknown> {
  const d = task.data
  const due = str(d.due_date)
  const record: Record<string, unknown> = {
    ref,
    title: str(d.title) ?? "(untitled pilot task)",
    description: str(d.description) ?? "",
    assigned_to: assignee.name,
    assigned_by: requester?.name ?? assignee.name,
    status: STATUSES.has(d.status as string) ? d.status : "not_started",
    priority: PRIORITIES.has(d.priority as string) ? d.priority : "medium",
    ...(due && DAY.test(due) ? { due_date: due.slice(0, 10) } : {}),
    ...(str(d.brand) ? { brand: str(d.brand) } : {}),
    ...(str(d.notes) ? { notes: str(d.notes) } : {}),
    tags: [...new Set([...(Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === "string") : []), "pilot"])],
    comments: mapComments(d.comments),
    source: MIGRATION_SOURCE,
    pilot_task_id: task.id,
    ...(str(d.created_at) ? { pilot_created_at: str(d.created_at) } : {}),
    migrated_at: now,
    created_at: now,
    updated_at: now,
  }
  return record
}

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 2))

/** Two titles name the same work: one holds the other, or they share most of their words. */
export function similarTitles(a: string, b: string): boolean {
  const x = a.trim().toLowerCase(), y = b.trim().toLowerCase()
  if (!x || !y) return false
  if (x.includes(y) || y.includes(x)) return true
  const wa = words(x), wb = words(y)
  if (!wa.size || !wb.size) return false
  let shared = 0
  for (const w of wa) if (wb.has(w)) shared++
  return shared / (wa.size + wb.size - shared) >= 0.6
}

export interface PlanItem {
  pilotId: string
  docId: string
  title: string
  assignee: string
}

export interface MigrationPlan {
  counts: { total: number; open: number; closed: number; cancelled: number; archived: number; skipped: number; unmapped: number; already: number; toCreate: number }
  toCreate: PlanItem[]
  unmapped: { pilotId: string; title: string; assignedTo: string }[]
  /** An open CRM task, not a migrated one, with the same assignee and a similar title. */
  likelyDuplicates: { pilotId: string; title: string; mainId: string; mainRef: string | null; mainTitle: string }[]
}

/**
 * What a run would do. `existing` is the set of migrated document ids already in the CRM; `mainOpen` the open CRM
 * tasks of the people the pilot's tasks resolve to.
 */
export function planMigration(pilot: PilotTask[], roster: RosterPerson[], mainOpen: MainTask[], skip: string[], existing: Set<string>): MigrationPlan {
  const skipSet = new Set(skip)
  const counts = { total: pilot.length, open: 0, closed: 0, cancelled: 0, archived: 0, skipped: 0, unmapped: 0, already: 0, toCreate: 0 }
  const plan: MigrationPlan = { counts, toCreate: [], unmapped: [], likelyDuplicates: [] }
  for (const t of [...pilot].sort((a, b) => a.id.localeCompare(b.id))) {
    const state = pilotState(t.data)
    counts[state]++
    if (state !== "open") continue
    if (skipSet.has(t.id)) {
      counts.skipped++
      continue
    }
    const title = str(t.data.title) ?? "(untitled pilot task)"
    const docId = migratedDocId(t.id)
    if (existing.has(docId)) {
      counts.already++
      continue
    }
    const who = PILOT_ID.test(t.id) ? resolvePerson(t.data.assigned_to, roster) : null
    if (!who) {
      counts.unmapped++
      plan.unmapped.push({ pilotId: t.id, title, assignedTo: str(t.data.assigned_to) ?? "" })
      continue
    }
    counts.toCreate++
    plan.toCreate.push({ pilotId: t.id, docId, title, assignee: who.name })
    for (const m of mainOpen) {
      if (m.data.source === MIGRATION_SOURCE || m.data.assigned_to !== who.name) continue
      if (!isOpenTask(m.data.status)) continue
      const mainTitle = str(m.data.title) ?? ""
      if (similarTitles(title, mainTitle)) plan.likelyDuplicates.push({ pilotId: t.id, title, mainId: m.id, mainRef: str(m.data.ref) ?? null, mainTitle })
    }
  }
  return plan
}

/** Whether rollback may put a migrated task away: nobody has edited it since it was written, and it is still open. */
export function rollbackDecision(data: Record<string, unknown> | null): "archive" | "edited" | "already" | "not-migrated" {
  if (!data || data.source !== MIGRATION_SOURCE || typeof data.migrated_at !== "string") return "not-migrated"
  if (data.is_archived === true || data.pilot_rolled_back_at) return "already"
  return data.updated_at === data.migrated_at ? "archive" : "edited"
}

/**
 * The patch rollback writes: completed, archived and marked. Completed is what takes it off every open list, since no list
 * looks at `is_archived` and there is no other closed status (lib/task-rule.ts); the marks say it was put away, not done.
 */
export function rollbackPatch(now: string): Record<string, unknown> {
  return { status: "completed", completed_date: now, is_archived: true, archived_at: now, pilot_rolled_back_at: now, updated_at: now }
}

/** A sha256 of the pilot ids a run touched, for the ledger (which keeps ids and hashes, never text). */
export function idsHash(ids: string[]): string {
  return createHash("sha256").update(JSON.stringify([...ids].sort()), "utf8").digest("hex")
}

/** The request's skip list: pilot ids only, at most 500. Null when it is unusable. */
export function parseSkip(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > 500 || !raw.every((x) => typeof x === "string" && PILOT_ID.test(x))) return null
  return [...new Set(raw as string[])]
}

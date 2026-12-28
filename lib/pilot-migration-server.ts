/**
 * Polí slice 4b's runs (lib/pilot-migration.ts maps; this reads and writes). Server only.
 *
 *  - dry-run: reads the pilot and the CRM, writes nothing, and answers counts, what would be created, what cannot be
 *    mapped, and likely duplicates.
 *  - write: ONE transaction per run (lib/agent/ledger-server.ts `AgentDb.run`). It reads the TSK counter and every
 *    target document first, then creates each task with its reference, moves the counter, and records ONE ledger task
 *    for the run (`task_created`, `run_started`, `edit_applied` with reason `pilot-migrated` and the hash of the ids,
 *    then `done`). A task already migrated is left alone, so a repeat run writes nothing for it.
 *  - rollback: one transaction; puts away (completes and archives) only migrated tasks nobody has edited since, and records one ledger task
 *    (reason `pilot-rolled-back`).
 *
 * `PilotDeps` is injectable so the tests run on the in-memory store.
 */
import { advance, buildEntry, newTask, type AgentTask } from "./agent/ledger"
import type { AgentDb } from "./agent/ledger-server"
import { REF_COUNTER_COLLECTION, formatRef, nextNumberFrom, refCounterDocId } from "./record-refs"
import {
  MAX_PER_RUN, MIGRATION_SOURCE, idsHash, mapPilotTask, planMigration, resolvePerson, rollbackDecision, rollbackPatch,
  type MainTask, type MigrationPlan, type PilotTask, type RosterPerson,
} from "./pilot-migration"
import { hasDueDate } from "./task-rule"

export const CRM_TASKS = "crm_tasks"
const SKILL = "chief-of-staff"

export interface PilotDeps {
  db: AgentDb
  now: () => string
  /** Every task in the pilot's `crm_tasks` (lib/pilot-migration-source.ts), read only. */
  readPilot: () => Promise<PilotTask[]>
  /** The roster (`crm_team_members`): id, name and address of each person. */
  roster: () => Promise<RosterPerson[]>
  /** CRM tasks with one field equal to a value, at most `limit`. */
  tasksWhere: (field: string, value: string, limit: number) => Promise<MainTask[]>
}

export class MigrationRefused extends Error {
  constructor(message: string, public readonly code: "too-many" | "unmapped" | "undated" | "nothing") {
    super(message)
  }
}

async function readAndPlan(deps: PilotDeps, skip: string[]): Promise<{ plan: MigrationPlan; pilot: PilotTask[]; roster: RosterPerson[] }> {
  const [pilot, roster, migrated] = await Promise.all([deps.readPilot(), deps.roster(), deps.tasksWhere("source", MIGRATION_SOURCE, 1000)])
  const names = [...new Set(pilot.map((t) => resolvePerson(t.data.assigned_to, roster)?.name).filter((n): n is string => !!n))]
  const mainOpen = (await Promise.all(names.map((n) => deps.tasksWhere("assigned_to", n, 500)))).flat()
  const plan = planMigration(pilot, roster, mainOpen, skip, new Set(migrated.map((m) => m.id)))
  return { plan, pilot, roster }
}

export async function dryRun(deps: PilotDeps, skip: string[]): Promise<MigrationPlan> {
  return (await readAndPlan(deps, skip)).plan
}

function runLedger(id: string, objective: string, step: string, actor: string, at: string, reasonCode: string, hash: string) {
  const event = `${CRM_TASKS}:${MIGRATION_SOURCE}`
  let task: AgentTask = newTask({ id, property: "434", objective, workflow: `${SKILL}/${step}`, budgetUsd: 0, lineage: { event }, requestedBy: actor, now: at })
  const e1 = buildEntry(task, { kind: "task_created", actor, refs: { event } }, at)
  task = advance(task, e1)
  const e2 = buildEntry(task, { kind: "run_started", actor }, at)
  task = advance(task, e2, "running")
  const e3 = buildEntry(task, { kind: "edit_applied", actor, refs: { record: event }, reasonCode, hashes: { input: hash } }, at)
  task = advance(task, e3, "done")
  return { task, entries: [e1, e2, e3] }
}

export interface WriteResult {
  runId: string
  created: { pilotId: string; id: string; ref: string }[]
  alreadyMigrated: string[]
  plan: MigrationPlan
}

/** write: every open, mapped, unskipped pilot task not yet migrated, in one transaction. Refuses while any is unmapped. */
export async function writeMigration(deps: PilotDeps, skip: string[], actor = "founder"): Promise<WriteResult> {
  const { plan, pilot, roster } = await readAndPlan(deps, skip)
  if (plan.counts.unmapped) throw new MigrationRefused(`${plan.counts.unmapped} open pilot task(s) have no roster assignee. Skip them or fix the roster; nothing was written.`, "unmapped")
  if (!plan.toCreate.length) throw new MigrationRefused("Nothing to migrate.", "nothing")
  if (plan.toCreate.length > MAX_PER_RUN) throw new MigrationRefused(`${plan.toCreate.length} tasks is more than one run takes (${MAX_PER_RUN}). Skip some and run again.`, "too-many")
  const byId = new Map(pilot.map((t) => [t.id, t]))
  // Every To do row has a date (lib/task-rule.ts), and none is made up for a task that came without one.
  const undated = plan.toCreate.filter((p) => !hasDueDate(byId.get(p.pilotId)?.data.due_date))
  if (undated.length) throw new MigrationRefused(`${undated.length} open pilot task(s) have no due date: ${undated.map((p) => p.pilotId).join(", ")}. Skip them or date them in the pilot; nothing was written.`, "undated")
  const now = deps.now()
  const runId = `pilot-migration-${Date.parse(now)}`
  return deps.db.run(async (tx) => {
    const counter = await tx.getDoc(REF_COUNTER_COLLECTION, refCounterDocId("TSK"))
    // Read every target first: a task a racing run already wrote is left alone (all reads before any write).
    const present = await Promise.all(plan.toCreate.map((p) => tx.getDoc(CRM_TASKS, p.docId)))
    let n = nextNumberFrom("TSK", counter)
    const created: WriteResult["created"] = []
    const alreadyMigrated: string[] = []
    const records: [string, Record<string, unknown>][] = []
    plan.toCreate.forEach((p, i) => {
      if (present[i]) {
        alreadyMigrated.push(p.pilotId)
        return
      }
      const t = byId.get(p.pilotId)!
      const ref = formatRef("TSK", n++)
      records.push([p.docId, mapPilotTask(t, resolvePerson(t.data.assigned_to, roster)!, resolvePerson(t.data.requester_id ?? t.data.requester_name ?? t.data.created_by, roster), ref, now)])
      created.push({ pilotId: p.pilotId, id: p.docId, ref })
    })
    if (!created.length) return { runId, created, alreadyMigrated, plan }
    for (const [id, data] of records) tx.createDoc(CRM_TASKS, id, data)
    tx.mergeDoc(REF_COUNTER_COLLECTION, refCounterDocId("TSK"), { next: n, updated_at: now })
    const { task, entries } = runLedger(runId, "pilot-migration-write", "pilot-migration", actor, now, "pilot-migrated", idsHash(created.map((c) => c.pilotId)))
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { runId, created, alreadyMigrated, plan }
  })
}

export interface RollbackResult {
  runId: string | null
  archived: string[]
  edited: string[]
  already: string[]
}

/** rollback: puts away migrated tasks nobody has edited since; an edited one is listed and left as it is. */
export async function rollbackMigration(deps: PilotDeps, actor = "founder"): Promise<RollbackResult> {
  const ids = (await deps.tasksWhere("source", MIGRATION_SOURCE, 1000)).map((m) => m.id).sort()
  const now = deps.now()
  const runId = `pilot-rollback-${Date.parse(now)}`
  return deps.db.run(async (tx) => {
    const current = await Promise.all(ids.map((id) => tx.getDoc<Record<string, unknown>>(CRM_TASKS, id)))
    const out: RollbackResult = { runId: null, archived: [], edited: [], already: [] }
    ids.forEach((id, i) => {
      const d = rollbackDecision(current[i])
      if (d === "archive") out.archived.push(id)
      else if (d === "edited") out.edited.push(id)
      else if (d === "already") out.already.push(id)
    })
    if (!out.archived.length) return out
    for (const id of out.archived) tx.mergeDoc(CRM_TASKS, id, rollbackPatch(now))
    const { task, entries } = runLedger(runId, "pilot-migration-rollback", "pilot-rollback", actor, now, "pilot-rolled-back", idsHash(out.archived))
    for (const e of entries) tx.appendEntry(e)
    tx.putTask(task)
    return { ...out, runId }
  })
}

/** The live dependencies: the default database (staging on a preview) and the pilot's read-only reader. */
export async function livePilotDeps(): Promise<PilotDeps> {
  const { getDb } = await import("./firebase-admin")
  const { firestoreAgentDb } = await import("./agent/ledger-server")
  const { readPilotTasks } = await import("./pilot-migration-source")
  const db = getDb()
  return {
    db: firestoreAgentDb(),
    now: () => new Date().toISOString(),
    readPilot: readPilotTasks,
    roster: async () =>
      (await db.collection("crm_team_members").get()).docs.flatMap((d) => {
        const x = d.data()
        return typeof x.name === "string" && typeof x.email === "string" ? [{ id: d.id, name: x.name.trim(), email: x.email.trim().toLowerCase() }] : []
      }),
    tasksWhere: async (field, value, limit) => (await db.collection(CRM_TASKS).where(field, "==", value).limit(limit).get()).docs.map((x) => ({ id: x.id, data: x.data() })),
  }
}

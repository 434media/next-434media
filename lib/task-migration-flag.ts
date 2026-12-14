/**
 * The unified-tasks migration flag (`crm_meta/task_migration`), read so that it fails closed (data model review N2,
 * founder's "Approve", 2026-12-14). Every task read and write picks its collection from this flag: true sends them to
 * the unified `crm_tasks`, false to the legacy per-person collections. A read that failed used to answer false, so a
 * task created or saved during a Firestore error landed in a legacy collection that the connector, To do and Ask never
 * read, and the save still reported success. Now a failed read throws, and the caller's read or write stops with an
 * error instead of being rerouted. Pure apart from the read it is given.
 */

/** Thrown when the flag could not be read: no task is read or written until it can be. */
export class TaskMigrationFlagUnreadable extends Error {
  constructor(cause: unknown) {
    super(`The task migration flag could not be read, so no task was read or written: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = "TaskMigrationFlagUnreadable"
  }
}

/** The flag document as Firestore returns it. */
export interface FlagSnapshot {
  exists: boolean
  data(): Record<string, unknown> | undefined
}

/**
 * Whether the migration has completed: true only when the document exists and holds `completed: true`. A missing
 * document or any other value is false (the migration has not run). A read that throws is TaskMigrationFlagUnreadable.
 */
export async function readTaskMigrationFlag(read: () => Promise<FlagSnapshot>): Promise<boolean> {
  let snap: FlagSnapshot
  try {
    snap = await read()
  } catch (error) {
    throw new TaskMigrationFlagUnreadable(error)
  }
  return snap.exists && snap.data()?.completed === true
}

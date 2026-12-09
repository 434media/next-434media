/**
 * When the legacy `crm_tasks_teams` collection may be wiped (M14, 2026-12-09 review). Pure.
 *
 * Before the unified-tasks migration, live readers still use the legacy per-owner collections (getAllTasks, the
 * fallback reads, the migration's own backfill), so wiping one loses tasks. The Core Data Model Spec retires an old
 * collection only after confirming the migration ran. And one DELETE must never wipe it by accident: the caller names
 * the collection it means to delete as an explicit confirmation.
 */
export const TEAM_TASKS_COLLECTION = "crm_tasks_teams"

/** The confirmation a caller must send (`?confirm=crm_tasks_teams`). */
export const TEAM_TASKS_DELETE_CONFIRM = TEAM_TASKS_COLLECTION

export type TeamTasksDeleteRefusal = { error: string; status: 400 | 409; code: string }

/** Null when the wipe may run; otherwise why not. The migration is checked first: no confirmation overrides it. */
export function teamTasksDeleteRefusal(input: { migrated: boolean; confirm: unknown }): TeamTasksDeleteRefusal | null {
  if (!input.migrated) {
    return {
      error:
        "The unified-tasks migration has not completed, so crm_tasks_teams is still read as a live task list. Nothing was deleted.",
      status: 409,
      code: "migration_incomplete",
    }
  }
  if (input.confirm !== TEAM_TASKS_DELETE_CONFIRM) {
    return {
      error: `Deleting every team task needs an explicit confirmation: send confirm=${TEAM_TASKS_DELETE_CONFIRM}. Nothing was deleted.`,
      status: 400,
      code: "confirmation_required",
    }
  }
  return null
}

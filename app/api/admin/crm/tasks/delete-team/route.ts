import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin, requireFullAdmin } from "@/lib/auth"
import { deleteAllTasksFromOwner, invalidateTaskMigrationFlag, isTaskMigrationCompleted } from "@/lib/firestore-crm"
import { teamTasksDeleteRefusal } from "@/lib/team-tasks-delete"

// Check admin access
async function requireAdmin() {
  const session = await getSession()

  if (!session) {
    return { error: "Unauthorized", status: 401 }
  }

  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Workspace email required", status: 403 }
  }

  return { session }
}

// DELETE /api/admin/crm/tasks/delete-team?confirm=crm_tasks_teams
//
// Deletes every task in the legacy crm_tasks_teams collection. Refused (M14) unless the unified-tasks migration has
// completed, read fresh rather than from the 30-second cache, and the caller confirms by naming the collection
// (lib/team-tasks-delete.ts). Full admins only.
export async function DELETE(request: NextRequest) {
  try {
    const authResult = await requireFullAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    invalidateTaskMigrationFlag()
    const refusal = teamTasksDeleteRefusal({
      migrated: await isTaskMigrationCompleted(),
      confirm: new URL(request.url).searchParams.get("confirm"),
    })
    if (refusal) {
      return NextResponse.json({ error: refusal.error, code: refusal.code }, { status: refusal.status })
    }

    const deletedCount = await deleteAllTasksFromOwner("teams")

    return NextResponse.json({
      success: true,
      message: `Deleted ${deletedCount} team tasks`,
      deletedCount
    })
  } catch (error) {
    console.error("Error deleting team tasks:", error)
    return NextResponse.json(
      { error: "Failed to delete team tasks" },
      { status: 500 }
    )
  }
}

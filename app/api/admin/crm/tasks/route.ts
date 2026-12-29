import { randomUUID } from "node:crypto"
import { type NextRequest, NextResponse } from "next/server"
import { getSession, hasFullAdmin, isAuthorizedAdmin, type User } from "@/lib/auth"
import { TASK_OWNER_FIELDS, changesAny, ownsRecord } from "@/lib/admin-roles"
import { recordOwnerOf } from "@/lib/firestore-team-members"
import {
  getUnifiedTasks,
  getUnifiedTaskById,
  createUnifiedTask,
  updateUnifiedTask,
  deleteUnifiedTask,
  completeUnifiedTask,
  uncompleteUnifiedTask,
  changeUnifiedTaskComments,
  getMasterListItemById,
  updateMasterListItem,
  deleteMasterListItem,
  isTaskMigrationCompleted,
} from "@/lib/firestore-crm"
import { SaveStepFailed, TaskPutRefused, applyCommentOp, checkTaskPut, firstComments, planFieldSave, runFieldSave, taskForViewer } from "@/lib/task-comments"
import { NextOwnerRefused, normalizeNextOwner, sameNextOwner } from "@/lib/next-owner"
import { resolveNextOwner } from "@/lib/next-owner-server"
import { founderDecision, founderEmails } from "@/lib/founder-guard"
import { readRosterEntry } from "@/lib/connector-434/permissions"
import { askActor } from "@/lib/ask/policy"
import { viewerOf } from "@/lib/core-model/route-helpers"
import { createdHisRow, maySeeTask, visibleTasks, type TaskViewer } from "@/lib/founder-rows"
import { creatorStampOf, taskViewerOf } from "@/lib/founder-rows-server"
import { OWNER_MISSING, hasOwner, newTaskProblem } from "@/lib/task-rule"
import type { Task } from "@/types/crm-types"

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}

/** The session as a comment's author: the only author a comment written through this route can have. */
function commentAuthorOf(session: User) {
  return { name: session.name, email: session.email, ...(session.picture ? { avatar: session.picture } : {}) }
}

/** Whether the viewer is the founder: only the founder sees who a private Person is on a task's next owner. */
async function isFounderViewer(session: User): Promise<boolean> {
  return (await viewerOf(session)).founder === true
}

/**
 * Whether the task with this id is one of the founder's rows this viewer may not see (TSK-113: his rows are his alone).
 * Such a row is answered as not found, for reads and writes alike, so the answer says nothing about it.
 */
async function hiddenFrom(viewer: TaskViewer, id: string): Promise<boolean> {
  if (viewer.founder) return false
  const task = await getUnifiedTaskById(id)
  return !!task && !maySeeTask(task as unknown as Record<string, unknown>, viewer)
}

const NOT_FOUND = () => NextResponse.json({ error: "Task not found" }, { status: 404 })

// GET — fetch tasks. Filters: ?id=, ?assignee=, ?status=, ?brand=
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }

    const { searchParams } = new URL(request.url)
    const id = searchParams.get("id")

    // Every task sent to the browser shows its next owner as this viewer may see it, and the founder's rows reach no one
    // else (TSK-113). The filter fails closed: when his rows cannot be told apart, this answers 500, never the whole list.
    const [founder, viewer] = await Promise.all([isFounderViewer(authResult.session), taskViewerOf(authResult.session)])

    if (id) {
      const task = await getUnifiedTaskById(id)
      if (!task || !maySeeTask(task as unknown as Record<string, unknown>, viewer)) return NOT_FOUND()
      return NextResponse.json({ success: true, task: taskForViewer(task, founder) })
    }

    const tasks = await getUnifiedTasks({
      assignee: searchParams.get("assignee") || undefined,
      status: searchParams.get("status") || undefined,
      brand: searchParams.get("brand") || undefined,
      client_id: searchParams.get("client_id") || undefined,
      opportunity_id: searchParams.get("opportunity_id") || undefined,
    })
    return NextResponse.json({ success: true, tasks: visibleTasks(tasks, viewer).map((t) => taskForViewer(t, founder)) })
  } catch (error) {
    console.error("Error fetching tasks:", error)
    return NextResponse.json({ error: "Failed to fetch tasks" }, { status: 500 })
  }
}

/**
 * The owner a new task is saved with: the one given, or the founder when nobody was (TSK-184: "NO ROW without an owner").
 * His name comes from the roster by his sign-in address (readFounderAssignee), never typed here; when it cannot be read
 * the create is refused rather than saved without an owner.
 */
async function ownerOfNew(given: unknown): Promise<string> {
  if (hasOwner(given)) return given
  const { readFounderAssignee } = await import("@/lib/agent/poli-server")
  const founder = await readFounderAssignee()
  if (!founder) throw new TaskPutRefused(OWNER_MISSING)
  return founder
}

// POST — create a task. A title and a due date are required; without `assigned_to` it is the founder's (lib/task-rule.ts).
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }

    const body = await request.json()

    if (!body.title?.trim()) {
      return NextResponse.json({ error: "Task title is required" }, { status: 400 })
    }
    const broken = newTaskProblem(body)
    if (broken) throw new TaskPutRefused(broken)

    const task = await createUnifiedTask({
      title: body.title.trim(),
      description: body.description || "",
      assigned_to: await ownerOfNew(body.assigned_to),
      secondary_assigned_to: body.secondary_assigned_to || [],
      assigned_by: body.assigned_by || "",
      // Who made it, from the session (lib/founder-rows-server.ts): a teammate keeps a task they put on his list.
      created_by: await creatorStampOf(authResult.session),
      brand: body.brand || undefined,
      status: body.status || "not_started",
      priority: body.priority || "medium",
      due_date: body.due_date,
      completed_date: body.completed_date || "",
      client_id: body.client_id || "",
      client_name: body.client_name || "",
      project_id: body.project_id || "",
      opportunity_id: body.opportunity_id || "",
      is_opportunity: body.is_opportunity || false,
      disposition: body.disposition || undefined,
      doc: body.doc || undefined,
      estimated_hours: body.estimated_hours || 0,
      actual_hours: body.actual_hours || 0,
      notes: body.notes || "",
      tags: body.tags || [],
      web_links: body.web_links || [],
      attachments: body.attachments || [],
      comments: firstComments(body.comments, commentAuthorOf(authResult.session), { now: new Date().toISOString(), newId: randomUUID }),
      tagged_users: body.tagged_users || [],
    })

    return NextResponse.json({ success: true, task: taskForViewer(task, await isFounderViewer(authResult.session)), id: task.id }, { status: 201 })
  } catch (error) {
    if (error instanceof TaskPutRefused) return NextResponse.json({ error: error.message }, { status: error.status })
    console.error("Error creating task:", error)
    return NextResponse.json({ error: "Failed to create task" }, { status: 500 })
  }
}

// PUT — update a task. `id` is required; `owner` is ignored. A body is one comment operation (`comment: { add }`,
// `{ edit }` or `{ delete }`, nothing else) or a field save; lib/task-comments.ts holds the rules.
export async function PUT(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }
    const session = authResult.session

    // Refuses a whole `comments` array and every system-owned field (TASK_SYSTEM_FIELDS), naming the key.
    const put = checkTaskPut(await request.json().catch(() => null))

    // Writes follow reads (TSK-113): a founder's row is not there for anyone but its creator and his named next owner. Checked
    // before anything else, so no other refusal says the row exists.
    const viewer = await taskViewerOf(session)
    if (await hiddenFrom(viewer, put.id)) return NOT_FOUND()

    if (put.kind === "comment") {
      // Applied to the stored comments in a transaction, so a note added since the drawer loaded survives. The author
      // is the session; only they may edit or delete their comment.
      const op = put.op
      const author = commentAuthorOf(session)
      const now = new Date().toISOString()
      const done = await changeUnifiedTaskComments(put.id, (stored, task) => {
        // Again in the transaction: the row may have become the founder's since the check above.
        if (!maySeeTask(task, viewer)) throw new TaskPutRefused("Task not found", 404)
        return applyCommentOp(stored, op, author, { now, newId: randomUUID })
      })
      if (!done) return NextResponse.json({ error: "Task not found" }, { status: 404 })
      const shown = taskForViewer(done.task, await isFounderViewer(session))
      return NextResponse.json({ success: true, task: shown, ...(done.result.comment ? { comment: done.result.comment } : {}) })
    }

    const id = put.id
    const updates: Record<string, unknown> = { ...put.updates }

    // Role matrix (security log ADM-5): crm_only and interns may edit any task, but reassign only their own, so a delete
    // (own tasks only) cannot be reached by taking a task over. Full admins may reassign anyone's.
    if (changesAny(null, updates, TASK_OWNER_FIELDS) && !(await hasFullAdmin(session))) {
      const current = await getUnifiedTaskById(id)
      // The stored task carries secondary_assigned_to and created_by, which the Task type leaves out.
      const owners = current as unknown as Record<string, unknown> | null
      // A row of the founder's that this person created stays theirs to reassign (founder, 2026-12-15).
      if (owners && changesAny(owners, updates, TASK_OWNER_FIELDS) &&
          !ownsRecord(await recordOwnerOf(session), owners.assigned_to, owners.secondary_assigned_to, owners.created_by) && !createdHisRow(owners, viewer)) {
        return NextResponse.json({ error: "Forbidden: you can reassign only your own tasks" }, { status: 403 })
      }
    }

    // The stored task, read once when the save depends on it: a reopen, and the next owner's comparison.
    const hasNextOwner = Object.prototype.hasOwnProperty.call(updates, "next_owner")
    const mayReopen = typeof updates.status === "string" && updates.status !== "completed"
    const existing = hasNextOwner || mayReopen ? await getUnifiedTaskById(id) : null

    if (hasNextOwner) {
      // Checked as the connector checks it, and stamped from the session in the ledger's actor form, so a drawer save
      // cannot store a malformed or unattributed value (plan 2a). Any key but kind, agent, name and person_id is refused.
      const founder = founderDecision(session, founderEmails()).allowed
      const actor = askActor({ founder, memberId: founder ? null : (await readRosterEntry(session.email))?.id })
      if (!actor) {
        return NextResponse.json({ error: "Forbidden: only the founder or a roster member can set who acts next" }, { status: 403 })
      }
      const next = await resolveNextOwner(updates.next_owner, { actor, at: new Date().toISOString(), viewer: await viewerOf(session), client: "admin" })
      // The same next owner again is no change: its first stamp (who set it, and when) stays true.
      const unchanged = next ? sameNextOwner(normalizeNextOwner(existing?.next_owner), next) : existing?.next_owner === undefined
      if (unchanged) delete updates.next_owner
      else updates.next_owner = next // null removes the field: the owner acts next
    }

    // Only persist back to the legacy master_list PRE-migration. Post-migration
    // the unified `crm_tasks` collection is authoritative; the master_list docs
    // are stale same-id duplicates, so routing edits there left the live
    // `crm_tasks` doc unchanged (the edit reverted on refresh).
    const migrated = await isTaskMigrationCompleted()
    if (!migrated) {
      const masterListItem = await getMasterListItemById(id)
      if (masterListItem) {
        // The legacy list has no next owner; refuse rather than answer as if it were saved.
        if (Object.prototype.hasOwnProperty.call(updates, "next_owner")) {
          return NextResponse.json({ error: "Who acts next can be set only after the task migration" }, { status: 400 })
        }
        const masterListUpdates = mapToMasterListUpdates(updates)
        await updateMasterListItem(id, masterListUpdates)
        return NextResponse.json({
          success: true,
          task: taskForViewer({ id, ...updates }, await isFounderViewer(session)),
          source: "master_list",
        })
      }
    }

    // Completing or reopening writes the other fields first, then the status step, so neither is lost.
    const plan = planFieldSave(updates, existing?.status)
    const done = await runFieldSave(plan, {
      update: (fields) => updateUnifiedTask(id, fields as Partial<Task>),
      complete: () => completeUnifiedTask(id),
      reopen: (status) => uncompleteUnifiedTask(id, status),
    })
    const task = taskForViewer(done.task, await isFounderViewer(session))
    if (done.completed) return NextResponse.json({ success: true, task, completed: true })
    if (done.reactivated) return NextResponse.json({ success: true, task, reactivated: true })
    return NextResponse.json({ success: true, task })
  } catch (error) {
    if (error instanceof TaskPutRefused) return NextResponse.json({ error: error.message }, { status: error.status })
    if (error instanceof NextOwnerRefused) return NextResponse.json({ error: error.message }, { status: 400 })
    if (error instanceof SaveStepFailed) {
      console.error("[PUT /api/admin/crm/tasks] status step failed after saving", error.saved, error.cause)
      const what = error.step === "complete" ? "completed" : "reopened"
      return NextResponse.json({ error: "The other changes were saved, but the task was not " + what + ". Try again.", saved: error.saved }, { status: 500 })
    }
    console.error("Error updating task:", error)
    return NextResponse.json({ error: "Failed to update task" }, { status: 500 })
  }
}

// DELETE — delete a task by id. `owner` is ignored.
export async function DELETE(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }

    const { searchParams } = new URL(request.url)
    const id = searchParams.get("id")
    if (!id) {
      return NextResponse.json({ error: "Task ID is required" }, { status: 400 })
    }

    // The founder's rows are his alone (TSK-113): to anyone else, his row is not there to delete. The teammate who
    // created one keeps it, and may delete it as their own (founder, 2026-12-15).
    const viewer = await taskViewerOf(authResult.session)
    if (await hiddenFrom(viewer, id)) return NOT_FOUND()

    // Role matrix (security log ADM-5): full admins delete any task; crm_only and interns only their own.
    const fullAdmin = await hasFullAdmin(authResult.session)

    // Only consult the legacy master_list PRE-migration. Post-migration the
    // unified `crm_tasks` collection is the source of truth, and the master_list
    // docs are stale duplicates that share the same ids — so the old
    // "check master_list first" routed deletes to the invisible copy and left
    // the live `crm_tasks` doc untouched (it reappeared on refresh).
    const migrated = await isTaskMigrationCompleted()
    if (!migrated) {
      const masterListItem = await getMasterListItemById(id)
      if (masterListItem) {
        if (!fullAdmin) {
          return NextResponse.json({ error: "Forbidden: full admin access required" }, { status: 403 })
        }
        await deleteMasterListItem(id)
        return NextResponse.json({ success: true, message: "Task deleted", source: "master_list" })
      }
    }

    // Verify the task exists before reporting success — a silent no-op delete
    // used to masquerade as success.
    const existing = await getUnifiedTaskById(id)
    if (!existing) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 })
    }
    const owners = existing as unknown as Record<string, unknown>
    if (!fullAdmin && !ownsRecord(await recordOwnerOf(authResult.session), owners.assigned_to, owners.secondary_assigned_to, owners.created_by) && !createdHisRow(owners, viewer)) {
      return NextResponse.json({ error: "Forbidden: you can delete only your own tasks" }, { status: 403 })
    }
    await deleteUnifiedTask(id)
    return NextResponse.json({ success: true, message: "Task deleted" })
  } catch (error) {
    console.error("Error deleting task:", error)
    return NextResponse.json({ error: "Failed to delete task" }, { status: 500 })
  }
}

// Map task fields back to master-list field names (for tasks that originated
// in the legacy master_list collection).
function mapToMasterListUpdates(taskUpdates: Record<string, unknown>): Record<string, unknown> {
  const masterListUpdates: Record<string, unknown> = {}
  if (taskUpdates.title !== undefined) masterListUpdates.task = taskUpdates.title
  if (taskUpdates.description !== undefined) masterListUpdates.description = taskUpdates.description
  if (taskUpdates.due_date !== undefined) masterListUpdates.task_due_date = taskUpdates.due_date
  if (taskUpdates.status !== undefined) {
    const statusMap: Record<string, string> = {
      not_started: "To Do",
      in_progress: "In Progress",
      to_do: "To Do",
      ready_for_review: "Ready for Review",
      completed: "Complete",
    }
    masterListUpdates.task_status =
      statusMap[taskUpdates.status as string] || taskUpdates.status
  }
  if (taskUpdates.priority !== undefined) masterListUpdates.priority = taskUpdates.priority
  if (taskUpdates.notes !== undefined) masterListUpdates.notes = taskUpdates.notes
  if (taskUpdates.tags !== undefined) masterListUpdates.tags = taskUpdates.tags
  if (taskUpdates.web_links !== undefined) {
    masterListUpdates.links = Array.isArray(taskUpdates.web_links)
      ? (taskUpdates.web_links as string[]).join("\n")
      : taskUpdates.web_links
    masterListUpdates.web_links = taskUpdates.web_links
  }
  if (taskUpdates.assigned_to !== undefined) {
    masterListUpdates.assignee = [{ name: taskUpdates.assigned_to }]
  }
  if (taskUpdates.secondary_assigned_to !== undefined) {
    masterListUpdates.secondary_assigned_to = taskUpdates.secondary_assigned_to
  }
  if (taskUpdates.brand !== undefined) {
    masterListUpdates.team = taskUpdates.brand ? [taskUpdates.brand] : []
  }
  if (taskUpdates.is_opportunity !== undefined) {
    masterListUpdates.is_opportunity = taskUpdates.is_opportunity
  }
  if (taskUpdates.disposition !== undefined) masterListUpdates.disposition = taskUpdates.disposition
  if (taskUpdates.doc !== undefined) masterListUpdates.doc = taskUpdates.doc
  if (taskUpdates.comments !== undefined) masterListUpdates.comments = taskUpdates.comments
  if (taskUpdates.attachments !== undefined) masterListUpdates.attachments = taskUpdates.attachments
  if (taskUpdates.tagged_users !== undefined) masterListUpdates.tagged_users = taskUpdates.tagged_users
  if (taskUpdates.client_id !== undefined) masterListUpdates.client_id = taskUpdates.client_id
  if (taskUpdates.client_name !== undefined) masterListUpdates.client_name = taskUpdates.client_name
  if (taskUpdates.is_social_post !== undefined) masterListUpdates.is_social_post = taskUpdates.is_social_post
  if (taskUpdates.social_post_date !== undefined) masterListUpdates.social_post_date = taskUpdates.social_post_date
  if (taskUpdates.social_platforms !== undefined) masterListUpdates.social_platforms = taskUpdates.social_platforms
  return masterListUpdates
}

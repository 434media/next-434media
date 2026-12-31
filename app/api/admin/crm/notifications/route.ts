import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin } from "@/lib/auth"
import { 
  sendCommentNotification, 
  sendAssignmentNotification,
  getUnreadNotifications, 
  markNotificationsAsRead 
} from "@/lib/notifications"
import { getContentPostById, getUnifiedTaskById } from "@/lib/firestore-crm"
import { recordOwnerOf } from "@/lib/firestore-team-members"
import { maySeeTask } from "@/lib/founder-rows"
import { taskViewerOf } from "@/lib/founder-rows-server"
import type { User } from "@/lib/session-cookie"

// Check admin access
async function requireAdmin() {
  const session = await getSession()

  if (!session) {
    return { error: "Unauthorized", status: 401 }
  }

  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 }
  }

  return { session }
}

/**
 * The link that opens the stored record a comment is on: a task's drawer (?openTask=, app/admin/tasks/page.tsx) or a
 * content post's (?openContent=, app/admin/content/page.tsx). Undefined when there is no such record, or it is a task
 * this person may not see (lib/founder-rows.ts).
 */
async function recordLink(id: unknown, isContentPost: boolean, session: User): Promise<string | undefined> {
  try {
    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "https://434media.com"
    if (isContentPost) {
      const post = await getContentPostById(String(id))
      return post ? `${baseUrl}/admin/content?openContent=${encodeURIComponent(post.id)}` : undefined
    }
    const task = await getUnifiedTaskById(String(id))
    if (!task || !maySeeTask(task as unknown as Record<string, unknown>, await taskViewerOf(session))) return undefined
    return `${baseUrl}/admin/tasks?openTask=${encodeURIComponent(task.id)}`
  } catch (error) {
    console.error("[POST /api/admin/crm/notifications] the record could not be read; no link:", error)
    return undefined
  }
}

// GET - Fetch unread notifications for the current user
export async function GET() {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const { session } = authResult
    const result = await getUnreadNotifications(session.email)
    
    return NextResponse.json(result)
  } catch (error) {
    console.error("Error fetching notifications:", error)
    return NextResponse.json(
      { error: "Failed to fetch notifications" },
      { status: 500 }
    )
  }
}

// POST - Send a notification for a comment mention or task assignment
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const body = await request.json()

    // Check if this is an assignment notification
    if (body.notificationType === 'assignment' || body.notificationType === 'tagged') {
      // Validate required fields for assignment notifications
      if (!body.taskId || !body.taskTitle || !body.assignedEmails || !body.assignedBy) {
        return NextResponse.json(
          { error: "Missing required fields: taskId, taskTitle, assignedEmails, assignedBy" },
          { status: 400 }
        )
      }

      const result = await sendAssignmentNotification({
        taskId: body.taskId,
        taskTitle: body.taskTitle,
        assignedEmails: body.assignedEmails,
        assignedBy: body.assignedBy,
        notificationType: body.notificationType,
        taskUrl: body.taskUrl,
      })

      return NextResponse.json(result)
    }

    // Default: comment mention notification
    // Validate required fields
    if (!body.taskId || !body.taskTitle || !body.comment || !body.mentionedEmails) {
      return NextResponse.json(
        { error: "Missing required fields: taskId, taskTitle, comment, mentionedEmails" },
        { status: 400 }
      )
    }

    // The author comes from the session: the name the roster gives the signed-in address, else the address itself.
    // The link comes from the stored record. Neither is read from the request.
    const { session } = authResult
    const { rosterName } = await recordOwnerOf(session)
    const isContentPost = Boolean(body.isContentPost)

    const result = await sendCommentNotification({
      taskId: body.taskId,
      taskTitle: body.taskTitle,
      comment: { ...body.comment, author_name: rosterName ?? session.email, author_email: session.email },
      mentionedEmails: body.mentionedEmails,
      taskUrl: await recordLink(body.taskId, isContentPost, session),
      isContentPost,
    })

    return NextResponse.json(result)
  } catch (error) {
    console.error("Error sending notification:", error)
    return NextResponse.json(
      { error: "Failed to send notification" },
      { status: 500 }
    )
  }
}

// PATCH - Mark notifications as read
export async function PATCH(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const body = await request.json()

    if (!body.notificationIds || !Array.isArray(body.notificationIds)) {
      return NextResponse.json(
        { error: "notificationIds array is required" },
        { status: 400 }
      )
    }

    const success = await markNotificationsAsRead(body.notificationIds)
    
    return NextResponse.json({ success })
  } catch (error) {
    console.error("Error marking notifications as read:", error)
    return NextResponse.json(
      { error: "Failed to mark notifications as read" },
      { status: 500 }
    )
  }
}

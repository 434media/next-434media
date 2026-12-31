import { getResend, DEFAULT_FROM } from './resend'
import { activeMemberAddresses } from './firestore-team-members'
import type { TaskComment } from '../types/crm-types'

interface NotificationData {
  taskId: string
  taskTitle: string
  comment: TaskComment
  mentionedEmails: string[]
  /** Built by the server from the stored record. Left out, the email has no button. */
  taskUrl?: string
  isContentPost?: boolean
}

interface AssignmentNotificationData {
  taskId: string
  taskTitle: string
  assignedEmails: string[]
  assignedBy: string
  notificationType: 'assignment' | 'tagged'
  taskUrl?: string
}

/**
 * Escape HTML special characters to prevent injection in email templates
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

/**
 * Validate that a URL is a safe HTTP(S) URL to prevent SSRF/injection
 */
function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return '#'
    }
    // Reject URLs with credentials
    if (parsed.username || parsed.password) {
      return '#'
    }
    return parsed.toString()
  } catch {
    return '#'
  }
}

/**
 * Send email notification to mentioned users through Resend, from the same
 * verified sender as the site's other CRM mail (DEFAULT_FROM). Recipients are
 * active people on the team roster, each at their one address. Any recipient
 * whose send fails is logged as an error and gets the Firestore in-app
 * notification instead.
 */
export async function sendCommentNotification(data: NotificationData): Promise<{ success: boolean; error?: string }> {
  const { taskTitle, comment, mentionedEmails, taskUrl } = data

  if (!mentionedEmails.length) {
    return { success: true } // No one to notify
  }

  // Keep only entries that are exactly an active team member's address. If the roster cannot be read, nothing is sent.
  const requested = new Set(mentionedEmails.map(email => typeof email === 'string' ? email.trim().toLowerCase() : ''))
  let validRecipients: string[]
  try {
    const active = await activeMemberAddresses()
    validRecipients = [...requested].filter(email => active.has(email))
  } catch (error) {
    console.error('[Notifications] The team roster could not be read; nothing sent:', error)
    return { success: false, error: 'The team roster could not be read' }
  }

  if (!validRecipients.length) {
    console.log('[Notifications] No active team members to notify')
    return { success: true }
  }

  try {
    const resend = getResend()

    // Create the email content
    // Sanitize taskUrl to prevent SSRF/injection
    const taskLink = taskUrl ? sanitizeUrl(taskUrl) : null

    // Escape user-controlled content to prevent HTML injection in email
    const safeTaskTitle = escapeHtml(taskTitle)
    const safeAuthorName = escapeHtml(comment.author_name)
    const safeCommentContent = escapeHtml(comment.content).replace(/\n/g, '<br>')

    const emailSubject = `[434 Media CRM] You were mentioned in: ${safeTaskTitle}`
    const emailBody = `
<html>
<body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
  <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
    <h2 style="color: #1a1a1a; border-bottom: 2px solid #eee; padding-bottom: 10px;">
      You were mentioned in a comment
    </h2>
    
    <div style="background-color: #f8f9fa; border-radius: 8px; padding: 16px; margin: 20px 0;">
      <p style="margin: 0 0 8px 0; font-weight: bold; color: #333;">
        ${safeAuthorName} commented on "${safeTaskTitle}":
      </p>
      <blockquote style="margin: 12px 0; padding: 12px 16px; border-left: 4px solid #4f46e5; background-color: white; border-radius: 4px;">
        ${safeCommentContent}
      </blockquote>
      <p style="margin: 8px 0 0 0; font-size: 12px; color: #666;">
        ${new Date(comment.created_at).toLocaleString('en-US', { 
          dateStyle: 'medium', 
          timeStyle: 'short' 
        })}
      </p>
    </div>
    
    ${taskLink ? `<div style="margin-top: 20px;">
      <a href="${taskLink}" 
         style="display: inline-block; background-color: #1a1a1a; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: 500;">
        View Task
      </a>
    </div>` : ''}
    
    <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">
    
    <p style="font-size: 12px; color: #999;">
      This is an automated notification from the 434 Media CRM.
      You received this email because you were mentioned in a task comment.
    </p>
  </div>
</body>
</html>
`

    // Send one email per recipient so addresses aren't shared between them.
    // Resend reports most failures in `error` rather than throwing, so both
    // shapes count as a failure.
    const results = await Promise.allSettled(
      validRecipients.map(async (recipient) => {
        const { error } = await resend.emails.send({
          from: DEFAULT_FROM,
          to: recipient,
          subject: emailSubject,
          html: emailBody,
        })
        if (error) throw new Error(`${error.name}: ${error.message}`)
      })
    )

    const failedRecipients = validRecipients.filter((_, i) => results[i].status === 'rejected')
    const successful = validRecipients.length - failedRecipients.length

    if (failedRecipients.length > 0) {
      console.error('[Notifications] Resend failed to send mention emails:',
        results.flatMap((r, i) => r.status === 'rejected'
          ? [{ recipient: validRecipients[i], reason: r.reason instanceof Error ? r.reason.message : String(r.reason) }]
          : [])
      )
      await storeNotificationInFirestore({ ...data, mentionedEmails: failedRecipients })
    }

    console.log(`[Notifications] Sent ${successful}/${validRecipients.length} notification emails`)
    
    return { 
      success: successful > 0,
      error: failedRecipients.length > 0 ? `${failedRecipients.length} emails failed to send` : undefined
    }
  } catch (error) {
    console.error('[Notifications] Failed to send notification:', error)
    
    // If Resend is unavailable, fall back to storing notification in Firestore
    // This allows the admin panel to show a notification badge
    await storeNotificationInFirestore({ ...data, mentionedEmails: validRecipients })
    
    return { 
      success: false, 
      error: error instanceof Error ? error.message : 'Unknown error' 
    }
  }
}

/**
 * Store notification in Firestore as a fallback
 * This allows showing notifications in the admin UI
 */
async function storeNotificationInFirestore(data: NotificationData): Promise<void> {
  try {
    // Dynamic import to avoid circular dependencies
    const { getDb } = await import('./firebase-admin')
    const db = getDb()
    
    const notificationCollection = db.collection('crm_notifications')
    
    // Normalize emails to lowercase for consistent matching
    const validEmails = data.mentionedEmails
      .filter(email => email.toLowerCase().endsWith('@434media.com'))
      .map(email => email.toLowerCase())
    
    await Promise.all(
      validEmails.map(async (email) => {
        await notificationCollection.add({
          recipient_email: email,
          type: 'mention',
          task_id: data.taskId,
          task_title: data.taskTitle,
          comment_id: data.comment.id,
          comment_author: data.comment.author_name,
          comment_preview: data.comment.content.substring(0, 100),
          created_at: new Date().toISOString(),
          read: false,
          is_content_post: data.isContentPost || false,
        })
      })
    )
    
    console.log(`[Notifications] Stored ${validEmails.length} fallback notifications in Firestore`)
  } catch (error) {
    console.error('[Notifications] Failed to store notification in Firestore:', error)
  }
}

/**
 * Send notification when a user is assigned or tagged in a task
 * Stores notifications in Firestore for in-app display
 */
export async function sendAssignmentNotification(data: AssignmentNotificationData): Promise<{ success: boolean; error?: string }> {
  const { taskId, taskTitle, assignedEmails, assignedBy, notificationType, taskUrl } = data

  if (!assignedEmails.length) {
    return { success: true } // No one to notify
  }

  // Filter to only 434media.com emails (case-insensitive)
  const validRecipients = assignedEmails.filter(email => 
    email.toLowerCase().endsWith('@434media.com')
  )

  if (!validRecipients.length) {
    return { success: true }
  }

  // Store notification in Firestore for in-app display
  try {
    await storeAssignmentNotificationInFirestore({
      taskId,
      taskTitle,
      assignedEmails: validRecipients,
      assignedBy,
      notificationType,
      taskUrl,
    })
    
    return { success: true }
  } catch (error) {
    console.error('Failed to create in-app notifications:', error)
    return { success: false, error: 'Failed to create notifications' }
  }
}

/**
 * Store assignment notification in Firestore
 */
async function storeAssignmentNotificationInFirestore(data: AssignmentNotificationData): Promise<void> {
  try {
    const { getDb } = await import('./firebase-admin')
    const db = getDb()
    
    const notificationCollection = db.collection('crm_notifications')
    
    // Normalize emails to lowercase for consistent matching
    const normalizedEmails = data.assignedEmails.map(email => email.toLowerCase())
    
    await Promise.all(
      normalizedEmails.map(async (email) => {
        await notificationCollection.add({
          recipient_email: email,
          type: data.notificationType,
          task_id: data.taskId,
          task_title: data.taskTitle,
          assigned_by: data.assignedBy,
          created_at: new Date().toISOString(),
          read: false,
        })
      })
    )
  } catch (error) {
    console.error('Failed to store assignment notification:', error)
  }
}

/**
 * The content pipeline's one "N drafts ready" alert per Generate run (lib/content-pipeline/run.ts): an in-app
 * notification that opens the first draft in the board's Review column. Uses the existing "system" type, which
 * the popover renders from `message`. Best-effort: a failure is logged, never thrown into the run.
 */
export async function sendDraftsReadyNotification(data: { recipients: string[]; message: string; postId: string; title: string; link?: string }): Promise<void> {
  const recipients = [...new Set(data.recipients.map(e => e.toLowerCase()).filter(e => e.endsWith('@434media.com')))]
  if (!recipients.length) return
  try {
    const { getDb } = await import('./firebase-admin')
    const collection = getDb().collection('crm_notifications')
    const created_at = new Date().toISOString()
    await Promise.all(recipients.map(recipient_email => collection.add({
      recipient_email, type: 'system', message: data.message, task_id: data.postId, task_title: data.title,
      is_content_post: true, created_at, read: false, ...(data.link ? { link: data.link } : {}),
    })))
  } catch (error) {
    console.error('Failed to store drafts-ready notification:', error)
  }
}

/**
 * Get unread notifications for a user
 */
export async function getUnreadNotifications(email: string): Promise<{
  success: boolean
  notifications: Array<{
    id: string
    type: string
    task_id: string
    task_title: string
    comment_author?: string
    comment_preview?: string
    assigned_by?: string
    created_at: string
    read: boolean
  }>
}> {
  try {
    const { getDb } = await import('./firebase-admin')
    const db = getDb()
    
    // Normalize email to lowercase for consistent matching
    const normalizedEmail = email.toLowerCase()
    
    let snapshot
    try {
      // Try with orderBy first (requires composite index)
      snapshot = await db
        .collection('crm_notifications')
        .where('recipient_email', '==', normalizedEmail)
        .where('read', '==', false)
        .orderBy('created_at', 'desc')
        .limit(20)
        .get()
    } catch {
      // If index doesn't exist, fall back to query without orderBy
      snapshot = await db
        .collection('crm_notifications')
        .where('recipient_email', '==', normalizedEmail)
        .where('read', '==', false)
        .limit(20)
        .get()
    }
    
    const notifications = snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    })) as Array<{
      id: string
      type: string
      task_id: string
      task_title: string
      comment_author?: string
      comment_preview?: string
      assigned_by?: string
      created_at: string
      read: boolean
    }>
    
    // Sort by created_at desc if we used the fallback query
    notifications.sort((a, b) => 
      new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    )
    
    return { success: true, notifications }
  } catch (error) {
    console.error('[Notifications] Failed to get notifications:', error)
    return { success: false, notifications: [] }
  }
}

/**
 * Mark notifications as read
 */
export async function markNotificationsAsRead(notificationIds: string[]): Promise<boolean> {
  try {
    const { getDb } = await import('./firebase-admin')
    const db = getDb()
    
    const batch = db.batch()
    
    notificationIds.forEach(id => {
      const ref = db.collection('crm_notifications').doc(id)
      batch.update(ref, { read: true, read_at: new Date().toISOString() })
    })
    
    await batch.commit()
    return true
  } catch (error) {
    console.error('[Notifications] Failed to mark notifications as read:', error)
    return false
  }
}

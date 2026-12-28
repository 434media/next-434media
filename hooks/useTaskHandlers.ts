"use client"

import { useState, type Dispatch, type SetStateAction } from "react"
import { responseError } from "@/lib/server-error"
import { memberEmailByName } from "@/lib/team-member-email"
import type {
  Task,
  TaskAttachment,
  TaskComment,
  CurrentUser,
  Brand,
  Disposition,
  DOC,
  Toast as ToastType,
} from "../components/crm/types"
import { sameNextOwner, type NextOwner } from "@/lib/next-owner"
import { newTaskProblem, savedTaskProblem } from "@/lib/task-rule"

// Task form data shape
export interface TaskFormData {
  title: string
  description: string
  assigned_to: string
  secondary_assigned_to: string[]
  brand: Brand | ""
  status: string
  priority: string
  due_date: string
  notes: string
  web_links: string[]
  tagged_users: string[]
  is_opportunity: boolean
  opportunity_id: string
  disposition: Disposition | ""
  doc: DOC | ""
  client_id: string
  client_name: string
  /** Who acts next. Sent only when changed, and only these keys: the server stamps who set it and when. */
  next_owner: NextOwnerChoice
}

/** The drawer's Next owner, as PUT /api/admin/crm/tasks takes it (lib/next-owner.ts checkNextOwnerInput). */
export type NextOwnerChoice =
  | { kind: "owner" }
  | { kind: "agent"; agent: string }
  | { kind: "person"; name: string; person_id?: string }

/** A stored value as the drawer's choice. Absent means the owner. Nothing the server stamped is carried. */
export function nextOwnerChoiceOf(n: NextOwner | undefined | null): NextOwnerChoice {
  if (n?.kind === "agent" && n.agent) return { kind: "agent", agent: n.agent }
  if (n?.kind === "person") return { kind: "person", name: n.name ?? "", ...(n.person_id ? { person_id: n.person_id } : {}) }
  return { kind: "owner" }
}

type HandOff = Exclude<NextOwnerChoice, { kind: "owner" }>

/** A hand-off as the route takes it: a person's name trimmed, an empty Person link left off. Null: the owner. */
function handOffOf(c: NextOwnerChoice): HandOff | null {
  if (c.kind === "person") return { kind: "person", name: c.name.trim(), ...(c.person_id ? { person_id: c.person_id } : {}) }
  return c.kind === "agent" ? c : null
}

export const EMPTY_TASK_FORM: TaskFormData = {
  title: "",
  description: "",
  assigned_to: "",
  secondary_assigned_to: [],
  brand: "",
  status: "not_started",
  priority: "medium",
  due_date: "",
  notes: "",
  web_links: [],
  tagged_users: [],
  is_opportunity: false,
  opportunity_id: "",
  disposition: "",
  doc: "",
  client_id: "",
  client_name: "",
  next_owner: { kind: "owner" },
}

/** The form as a task loads into it. Also the baseline a save is compared with, so only what was changed is sent. */
export function taskFormFromTask(task: Task): TaskFormData {
  const secondaryAssignees = task.secondary_assigned_to
    ? Array.isArray(task.secondary_assigned_to)
      ? task.secondary_assigned_to
      : [task.secondary_assigned_to]
    : []
  return {
    title: task.title,
    description: task.description || "",
    assigned_to: task.assigned_to || "",
    secondary_assigned_to: secondaryAssignees,
    brand: task.brand || "",
    status: task.status,
    priority: task.priority,
    due_date: task.due_date || "",
    notes: task.notes || "",
    web_links: task.web_links || [],
    tagged_users: task.tagged_users || [],
    is_opportunity: task.is_opportunity || false,
    opportunity_id: task.opportunity_id || "",
    disposition: task.disposition || "",
    doc: task.doc || "",
    client_id: task.client_id || "",
    client_name: task.client_name || "",
    next_owner: nextOwnerChoiceOf(task.next_owner),
  }
}

/**
 * The fields the drawer changed, against the task as it loaded. A save sends only these, so a due date or status an
 * assistant changed after the drawer opened is not silently put back (review M3). Comments never travel here: each is
 * its own operation. `next_owner` is sent only when who it names changed.
 */
export function changedTaskFields(loaded: TaskFormData, current: TaskFormData): Partial<TaskFormData> {
  const changed: Record<string, unknown> = {}
  for (const key of Object.keys(current) as (keyof TaskFormData)[]) {
    if (key === "next_owner") continue
    const a = loaded[key], b = current[key]
    const same = Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a ?? []) === JSON.stringify(b ?? []) : a === b
    if (!same) changed[key] = b
  }
  const next = handOffOf(current.next_owner)
  if (!sameNextOwner(handOffOf(loaded.next_owner), next)) changed.next_owner = next ?? { kind: "owner" }
  return changed as Partial<TaskFormData>
}

/** A person's name as the route accepts it: 2 to 80 characters. */
export const nextOwnerNameOk = (c: NextOwnerChoice) => c.kind !== "person" || (c.name.trim().length >= 2 && c.name.trim().length <= 80)

interface UseTaskHandlersProps {
  tasks: Task[]
  setTasks: Dispatch<SetStateAction<Task[]>>
  selectedTask: Task | null
  setSelectedTask: Dispatch<SetStateAction<Task | null>>
  taskForm: TaskFormData
  setTaskForm: Dispatch<SetStateAction<TaskFormData>>
  taskAttachments: TaskAttachment[]
  setTaskAttachments: Dispatch<SetStateAction<TaskAttachment[]>>
  showTaskModal: boolean
  setShowTaskModal: Dispatch<SetStateAction<boolean>>
  currentUser: CurrentUser | null
  /** The active team as the page loaded it: address to name. Who an assignee's name or an @mention reaches. */
  teamMembersMap: Record<string, string>
  setToast: Dispatch<SetStateAction<ToastType | null>>
  newLink: string
  setNewLink: Dispatch<SetStateAction<string>>
  newComment: string
  setNewComment: Dispatch<SetStateAction<string>>
  assigneeFilter: string
  loadTasks: () => Promise<void>
  // Linked panel state
  taskOpenedFromLinkedPanel: boolean
  setTaskOpenedFromLinkedPanel: Dispatch<SetStateAction<boolean>>
  currentOpportunityForLinked: { id: string } | null
  setLinkedTasks: Dispatch<SetStateAction<Task[]>>
  setShowLinkedTasksPanel: Dispatch<SetStateAction<boolean>>
}

export function useTaskHandlers({
  tasks,
  setTasks,
  selectedTask,
  setSelectedTask,
  taskForm,
  setTaskForm,
  taskAttachments,
  setTaskAttachments,
  showTaskModal,
  setShowTaskModal,
  currentUser,
  teamMembersMap,
  setToast,
  newLink,
  setNewLink,
  newComment,
  setNewComment,
  assigneeFilter,
  loadTasks,
  taskOpenedFromLinkedPanel,
  setTaskOpenedFromLinkedPanel,
  currentOpportunityForLinked,
  setLinkedTasks,
  setShowLinkedTasksPanel,
}: UseTaskHandlersProps) {
  const [isSavingTask, setIsSavingTask] = useState(false)
  const [isUploadingFile, setIsUploadingFile] = useState(false)

  // Helper to convert assignee name to email, from the live team. Null when no one, or more than one person, has the name.
  const getAssigneeEmail = (name: string): string | null =>
    memberEmailByName(Object.entries(teamMembersMap).map(([email, member]) => ({ name: member, email })), name)

  // Open task modal for editing
  const openTaskModal = (task: Task) => {
    setSelectedTask(task)
    setTaskForm(taskFormFromTask(task))
    setTaskAttachments(task.attachments || [])
    setShowTaskModal(true)
  }

  // Open task modal for creating a new task
  const handleAddTask = () => {
    const newTask: Task = {
      id: "",
      title: "",
      description: "",
      assigned_to: currentUser?.name || (assigneeFilter === "all" ? "" : assigneeFilter) || "",
      secondary_assigned_to: [],
      brand: undefined,
      status: "not_started",
      priority: "medium",
      due_date: "",
      notes: "",
      web_links: [],
      tagged_users: [],
      is_opportunity: false,
      disposition: undefined,
      doc: undefined,
      attachments: [],
      comments: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    setSelectedTask(newTask)
    setTaskForm({
      ...EMPTY_TASK_FORM,
      assigned_to: currentUser?.name || (assigneeFilter === "all" ? "" : assigneeFilter) || "",
    })
    setTaskAttachments([])
    setShowTaskModal(true)
  }

  // Open task from notification
  const handleOpenTaskFromNotification = async (taskId: string) => {
    let task = tasks.find(t => t.id === taskId)
    if (task) {
      openTaskModal(task)
      return
    }

    try {
      setToast({ message: "Loading task...", type: "success" })
      const response = await fetch("/api/admin/crm/tasks?all=true")
      if (!response.ok) throw new Error("Failed to fetch tasks")
      const data = await response.json()
      const freshTasks: Task[] = data.tasks || []
      setTasks(freshTasks)

      task = freshTasks.find(t => t.id === taskId)
      if (task) {
        openTaskModal(task)
      } else {
        setToast({ message: "Could not find the task", type: "error" })
      }
    } catch (err) {
      console.error("Failed to load task from notification:", err)
      setToast({ message: "Could not find the task", type: "error" })
    }
  }

  // Delete task
  const handleDeleteTask = async () => {
    if (!selectedTask) return
    if (!confirm("Are you sure you want to delete this task? This action cannot be undone.")) return

    setIsSavingTask(true)
    try {
      const response = await fetch(`/api/admin/crm/tasks?id=${selectedTask.id}`, {
        method: "DELETE",
        credentials: "include",
      })
      if (!response.ok) throw new Error(await responseError(response, "Couldn't delete the task."))

      setToast({ message: "Task deleted", type: "success" })
      setShowTaskModal(false)
      setSelectedTask(null)
      loadTasks()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Couldn't delete the task.", type: "error" })
    } finally {
      setIsSavingTask(false)
    }
  }

  // Bulk-delete tasks by id (from the table's multi-select). Deletes in parallel,
  // tolerates partial failure, and reports how many actually went.
  const handleBulkDeleteTasks = async (ids: string[]) => {
    if (ids.length === 0) return
    if (!confirm(`Delete ${ids.length} task${ids.length === 1 ? "" : "s"}? This action cannot be undone.`)) return

    const results = await Promise.allSettled(
      ids.map((id) =>
        fetch(`/api/admin/crm/tasks?id=${id}`, { method: "DELETE", credentials: "include" }).then(async (r) => {
          if (!r.ok) throw new Error(await responseError(r, "Couldn't delete the task."))
        })
      )
    )
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
    const failed = rejected.length
    // The first refusal's own reason, e.g. "You can delete only your own tasks."
    const reason = rejected[0]?.reason instanceof Error ? ` ${rejected[0].reason.message}` : ""
    if (failed === 0) {
      setToast({ message: `${ids.length} task${ids.length === 1 ? "" : "s"} deleted`, type: "success" })
    } else if (failed === ids.length) {
      setToast({ message: `${failed === 1 ? "The task wasn't" : `None of the ${failed} tasks were`} deleted.${reason}`, type: "error" })
    } else {
      setToast({ message: `Deleted ${ids.length - failed} of ${ids.length}; ${failed} not deleted.${reason}`, type: "error" })
    }
    loadTasks()
  }

  // Delete all tasks assigned to Team
  const handleDeleteTeamTasks = async () => {
    if (!confirm("Are you sure you want to delete ALL tasks assigned to Team? This action cannot be undone.")) return

    try {
      // The server refuses unless the unified-tasks migration has completed and the collection is named (M14).
      const response = await fetch("/api/admin/crm/tasks/delete-team?confirm=crm_tasks_teams", {
        method: "DELETE",
        credentials: "include",
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "Failed to delete team tasks")

      setToast({ message: data.message || "Team tasks deleted", type: "success" })
      loadTasks()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Failed to delete team tasks", type: "error" })
    }
  }

  // Save task (create or update)
  const handleSaveTask = async () => {
    if (!selectedTask) return
    // The To do rule, checked before anything is sent: a new task needs its date, and a save cannot empty the date or the
    // owner. The drawer stays open with what was typed. The route checks the same (lib/task-rule.ts).
    const broken = selectedTask.id ? savedTaskProblem(changedTaskFields(taskFormFromTask(selectedTask), taskForm)) : newTaskProblem(taskForm)
    if (broken) {
      setToast({ message: broken, type: "error" })
      return
    }

    setIsSavingTask(true)
    try {
      const isNewTask = !selectedTask.id

      // Track who needs to be notified
      const assigneesToNotify: string[] = []
      const taggedToNotify: string[] = []

      if (isNewTask) {
        if (taskForm.assigned_to && taskForm.assigned_to !== currentUser?.name) {
          const email = getAssigneeEmail(taskForm.assigned_to)
          if (email && email !== currentUser?.email) assigneesToNotify.push(email)
        }
        for (const name of taskForm.secondary_assigned_to) {
          if (name !== currentUser?.name) {
            const email = getAssigneeEmail(name)
            if (email && email !== currentUser?.email && !assigneesToNotify.includes(email)) assigneesToNotify.push(email)
          }
        }
        for (const email of taskForm.tagged_users) {
          if (email !== currentUser?.email && !assigneesToNotify.includes(email)) taggedToNotify.push(email)
        }

        // The create is as it was: the drawer offers Next owner only once the task exists.
        const { next_owner: _nextOwner, ...createFields } = taskForm
        void _nextOwner
        const response = await fetch("/api/admin/crm/tasks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            ...createFields,
            created_by: currentUser?.name || currentUser?.email || "Unknown",
            attachments: taskAttachments,
            comments: selectedTask.comments || [],
          }),
        })
        if (!response.ok) throw new Error(await responseError(response, "Couldn't create the task."))

        const result = await response.json()
        const newTaskId = result.id || result.data?.id

        // Send notifications (async, don't block UI)
        if (assigneesToNotify.length > 0 && newTaskId) {
          fetch("/api/admin/crm/notifications", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              notificationType: "assignment",
              taskId: newTaskId,
              taskTitle: taskForm.title,
              assignedEmails: assigneesToNotify,
              assignedBy: currentUser?.name || "Someone",
            }),
          }).catch(err => console.error("Failed to send assignment notifications:", err))
        }
        if (taggedToNotify.length > 0 && newTaskId) {
          fetch("/api/admin/crm/notifications", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              notificationType: "tagged",
              taskId: newTaskId,
              taskTitle: taskForm.title,
              assignedEmails: taggedToNotify,
              assignedBy: currentUser?.name || "Someone",
            }),
          }).catch(err => console.error("Failed to send tagged notifications:", err))
        }

        setToast({ message: "Task created successfully", type: "success" })
      } else {
        // Update existing task: only what the drawer changed (changedTaskFields).
        const changes = changedTaskFields(taskFormFromTask(selectedTask), taskForm)
        if (changes.next_owner && !nextOwnerNameOk(changes.next_owner)) {
          setToast({ message: "Name the next owner in 2 to 80 characters.", type: "error" })
          return
        }
        if (Object.keys(changes).length === 0) {
          setToast({ message: "No changes to save", type: "success" })
          setShowTaskModal(false)
          setSelectedTask(null)
          if (taskOpenedFromLinkedPanel && currentOpportunityForLinked) setShowLinkedTasksPanel(true)
          setTaskOpenedFromLinkedPanel(false)
          return
        }
        const previousPrimaryAssignee = selectedTask.assigned_to
        const previousSecondaryAssignees = Array.isArray(selectedTask.secondary_assigned_to)
          ? selectedTask.secondary_assigned_to
          : selectedTask.secondary_assigned_to ? [selectedTask.secondary_assigned_to] : []
        const previousTaggedUsers = selectedTask.tagged_users || []

        if (taskForm.assigned_to && taskForm.assigned_to !== previousPrimaryAssignee && taskForm.assigned_to !== currentUser?.name) {
          const email = getAssigneeEmail(taskForm.assigned_to)
          if (email && email !== currentUser?.email) assigneesToNotify.push(email)
        }
        for (const name of taskForm.secondary_assigned_to) {
          if (!previousSecondaryAssignees.includes(name) && name !== currentUser?.name) {
            const email = getAssigneeEmail(name)
            if (email && email !== currentUser?.email && !assigneesToNotify.includes(email)) assigneesToNotify.push(email)
          }
        }
        for (const email of taskForm.tagged_users) {
          if (!previousTaggedUsers.includes(email) && email !== currentUser?.email) taggedToNotify.push(email)
        }

        const response = await fetch("/api/admin/crm/tasks", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            id: selectedTask.id,
            ...changes,
          }),
        })
        if (!response.ok) throw new Error(await responseError(response, "Couldn't save the task."))

        const result = await response.json()

        if (assigneesToNotify.length > 0) {
          fetch("/api/admin/crm/notifications", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              notificationType: "assignment",
              taskId: selectedTask.id,
              taskTitle: taskForm.title,
              assignedEmails: assigneesToNotify,
              assignedBy: currentUser?.name || "Someone",
            }),
          }).catch(err => console.error("Failed to send assignment notifications:", err))
        }
        if (taggedToNotify.length > 0) {
          fetch("/api/admin/crm/notifications", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              notificationType: "tagged",
              taskId: selectedTask.id,
              taskTitle: taskForm.title,
              assignedEmails: taggedToNotify,
              assignedBy: currentUser?.name || "Someone",
            }),
          }).catch(err => console.error("Failed to send tagged notifications:", err))
        }

        if (result.reactivated) {
          setToast({ message: "Task reactivated and moved back to active tasks", type: "success" })
        } else if (result.moved || result.completed) {
          setToast({ message: "Task marked as completed", type: "success" })
        } else {
          setToast({ message: "Task updated successfully", type: "success" })
        }
      }

      setShowTaskModal(false)
      setSelectedTask(null)
      await loadTasks()

      // If opened from linked panel, refresh linked tasks
      if (taskOpenedFromLinkedPanel && currentOpportunityForLinked) {
        const opportunityId = currentOpportunityForLinked.id
        const response = await fetch("/api/admin/crm/tasks", { credentials: "include" })
        if (response.ok) {
          const data = await response.json()
          const allTasks = data.tasks || []
          const refreshedLinkedTasks = allTasks.filter((t: Task) => t.opportunity_id === opportunityId)
          setLinkedTasks(refreshedLinkedTasks)
        }
        setTaskOpenedFromLinkedPanel(false)
        setShowLinkedTasksPanel(true)
      } else {
        setTaskOpenedFromLinkedPanel(false)
      }
    } catch (err) {
      setToast({
        message: err instanceof Error ? err.message : `Couldn't ${!selectedTask.id ? "create" : "save"} the task.`,
        type: "error",
      })
    } finally {
      setIsSavingTask(false)
    }
  }

  // Handle file upload - supports multiple files
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0 || !selectedTask || !currentUser) return

    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const maxSize = 50 * 1024 * 1024
      const fileSizeMB = (file.size / (1024 * 1024)).toFixed(1)

      if (file.size > maxSize) {
        setToast({ message: `File "${file.name}" is too large (${fileSizeMB}MB). Maximum size is 50MB.`, type: "error" })
        continue
      }

      const allowedTypes = [
        "image/jpeg", "image/png", "image/gif", "image/webp",
        "application/pdf",
        "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "text/plain", "text/csv",
      ]

      if (!allowedTypes.includes(file.type)) {
        setToast({ message: `File "${file.name}" type not supported. Use images, PDF, DOC, XLS, or TXT.`, type: "error" })
        continue
      }

      setIsUploadingFile(true)
      try {
        const formData = new FormData()
        formData.append("file", file)
        formData.append("folder", "crm-tasks")

        const response = await fetch("/api/upload/crm", {
          method: "POST",
          credentials: "include",
          body: formData,
        })

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}))
          const errorMessage = errorData.error || `Upload failed (${response.status})`
          if (response.status === 413) {
            setToast({ message: `File "${file.name}" is too large. Maximum size is 50MB.`, type: "error" })
          } else {
            setToast({ message: errorMessage, type: "error" })
          }
          continue
        }

        const data = await response.json()
        let fileType: "image" | "document" | "link" = "document"
        if (file.type.startsWith("image/")) fileType = "image"

        const newAttachment: TaskAttachment = {
          id: crypto.randomUUID(),
          name: file.name,
          type: fileType,
          url: data.url,
          uploaded_by: currentUser.name,
          uploaded_at: new Date().toISOString(),
        }

        const updatedAttachments = [...taskAttachments, newAttachment]
        setTaskAttachments(updatedAttachments)

        if (selectedTask.id) {
          await fetch("/api/admin/crm/tasks", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ id: selectedTask.id, attachments: updatedAttachments }),
          })
          setSelectedTask({ ...selectedTask, attachments: updatedAttachments })
          setTasks(prev => prev.map(t => t.id === selectedTask.id ? { ...t, attachments: updatedAttachments } : t))
        } else {
          setSelectedTask({ ...selectedTask, attachments: updatedAttachments })
        }

        setToast({ message: `File "${file.name}" uploaded successfully`, type: "success" })
      } catch (err) {
        console.error("Upload error:", err)
        const errorMsg = err instanceof Error ? err.message : "Unknown error"
        if (errorMsg.includes("Failed to fetch") || errorMsg.includes("NetworkError")) {
          setToast({ message: `Network error uploading "${file.name}". Check your connection.`, type: "error" })
        } else if (errorMsg.includes("401") || errorMsg.includes("Unauthorized")) {
          setToast({ message: `Session expired. Please sign in again.`, type: "error" })
        } else {
          setToast({ message: `Failed to upload "${file.name}": ${errorMsg}`, type: "error" })
        }
      }
    }

    setIsUploadingFile(false)
    e.target.value = ""
  }

  // Remove attachment
  const handleRemoveAttachment = async (attachmentId: string) => {
    if (!selectedTask) return

    const updatedAttachments = taskAttachments.filter(a => a.id !== attachmentId)
    setTaskAttachments(updatedAttachments)

    if (selectedTask.id) {
      try {
        await fetch("/api/admin/crm/tasks", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ id: selectedTask.id, attachments: updatedAttachments }),
        })
        setSelectedTask({ ...selectedTask, attachments: updatedAttachments })
        setTasks(prev => prev.map(t => t.id === selectedTask.id ? { ...t, attachments: updatedAttachments } : t))
      } catch (err) {
        console.error("Failed to remove attachment:", err)
      }
    } else {
      setSelectedTask({ ...selectedTask, attachments: updatedAttachments })
    }
  }

  // Handle file drop for drag and drop uploads
  const handleFileDrop = async (files: FileList) => {
    if (!files || files.length === 0 || !selectedTask || !currentUser) return

    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const maxSize = 50 * 1024 * 1024
      const fileSizeMB = (file.size / (1024 * 1024)).toFixed(1)

      if (file.size > maxSize) {
        setToast({ message: `File "${file.name}" is too large (${fileSizeMB}MB). Maximum size is 50MB.`, type: "error" })
        continue
      }

      const allowedTypes = [
        "image/jpeg", "image/png", "image/gif", "image/webp",
        "application/pdf",
        "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "text/plain", "text/csv",
      ]

      if (!allowedTypes.includes(file.type)) {
        setToast({ message: `File "${file.name}" type not supported. Use images, PDF, DOC, XLS, or TXT.`, type: "error" })
        continue
      }

      setIsUploadingFile(true)
      try {
        const formData = new FormData()
        formData.append("file", file)
        formData.append("folder", "crm-tasks")

        const response = await fetch("/api/upload/crm", {
          method: "POST",
          credentials: "include",
          body: formData,
        })

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}))
          setToast({ message: errorData.error || `Upload failed (${response.status})`, type: "error" })
          continue
        }

        const data = await response.json()
        let fileType: "image" | "document" | "link" = "document"
        if (file.type.startsWith("image/")) fileType = "image"

        const newAttachment: TaskAttachment = {
          id: crypto.randomUUID(),
          name: file.name,
          type: fileType,
          url: data.url,
          uploaded_by: currentUser.name,
          uploaded_at: new Date().toISOString(),
        }

        const updatedAttachments = [...taskAttachments, newAttachment]
        setTaskAttachments(updatedAttachments)

        if (selectedTask.id) {
          await fetch("/api/admin/crm/tasks", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ id: selectedTask.id, attachments: updatedAttachments }),
          })
        }

        setToast({ message: `Uploaded ${file.name}`, type: "success" })
      } catch (err) {
        console.error("Upload error:", err)
        setToast({ message: `Failed to upload ${file.name}`, type: "error" })
      } finally {
        setIsUploadingFile(false)
      }
    }
  }

  // Quick status change handler for TasksView
  const handleQuickStatusChange = async (taskId: string, newStatus: string) => {
    const task = tasks.find(t => t.id === taskId)
    if (!task) return

    setTasks(prev => prev.map(t => t.id === taskId ? { ...t, status: newStatus } : t))

    try {
      const response = await fetch("/api/admin/crm/tasks", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ id: taskId, status: newStatus }),
      })
      if (!response.ok) throw new Error(await responseError(response, "Couldn't update the status."))

      const result = await response.json()
      if (result.reactivated) {
        setToast({ message: "Task reactivated", type: "success" })
      } else if (result.moved || result.completed) {
        setToast({ message: "Task marked as completed", type: "success" })
      } else {
        setToast({ message: "Status updated", type: "success" })
      }
      loadTasks()
    } catch (err) {
      console.error("Failed to update status")
      setToast({ message: err instanceof Error ? err.message : "Couldn't update the status.", type: "error" })
      setTasks(prev => prev.map(t => t.id === taskId ? task : t))
    }
  }

  // Update task disposition via drag-and-drop in Kanban
  const handleUpdateTaskDisposition = async (taskId: string, disposition: Disposition) => {
    const task = tasks.find(t => t.id === taskId)
    if (!task) return

    const wasClosedWon = task.disposition === "closed_won"
    const shouldAutoSetDocTo100 = disposition === "closed_won" && task.is_opportunity
    const shouldAutoSetDocTo25 = task.is_opportunity && (wasClosedWon && disposition === "proposal" || disposition === "closed_lost")

    let docValue: DOC | undefined = undefined
    if (shouldAutoSetDocTo100) docValue = "100" as DOC
    else if (shouldAutoSetDocTo25) docValue = "25" as DOC

    try {
      const updatePayload: { id: string; disposition: Disposition; doc?: DOC } = {
        id: taskId, disposition,
      }
      if (docValue) updatePayload.doc = docValue

      const response = await fetch("/api/admin/crm/tasks", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(updatePayload),
      })
      if (!response.ok) throw new Error(await responseError(response, "Couldn't move the task."))

      setTasks(prev =>
        prev.map(t => {
          if (t.id === taskId) {
            const updates: Partial<Task> = { disposition }
            if (docValue) updates.doc = docValue
            return { ...t, ...updates }
          }
          return t
        })
      )

      const successMessage = shouldAutoSetDocTo100
        ? "Opportunity moved to Closed Won (DOC set to 100%)"
        : shouldAutoSetDocTo25
          ? `Opportunity moved to ${disposition === "proposal" ? "Proposal" : "Closed Lost"} (DOC set to 25%)`
          : "Task moved"
      setToast({ message: successMessage, type: "success" })
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Couldn't move the task.", type: "error" })
    }
  }

  // Add a web link to the task
  const handleAddLink = () => {
    if (newLink.trim()) {
      let url = newLink.trim()
      if (!url.startsWith("http://") && !url.startsWith("https://")) url = "https://" + url
      setTaskForm(prev => ({ ...prev, web_links: [...prev.web_links, url] }))
      setNewLink("")
    }
  }

  // Remove a web link
  const handleRemoveLink = (index: number) => {
    setTaskForm(prev => ({ ...prev, web_links: prev.web_links.filter((_, i) => i !== index) }))
  }

  // Toggle user tag
  const toggleUserTag = (email: string) => {
    setTaskForm(prev => ({
      ...prev,
      tagged_users: prev.tagged_users.includes(email)
        ? prev.tagged_users.filter(e => e !== email)
        : [...prev.tagged_users, email],
    }))
  }

  // One comment operation on a saved task. The route applies it to the comments as stored, so a note an assistant added
  // after the drawer opened survives, and answers with the stored array, which is what the drawer then shows.
  const sendCommentOp = async (
    taskId: string,
    comment: { add: { content: string; mentions: string[] } } | { edit: { comment_id: string; content: string } } | { delete: { comment_id: string } },
    fallback: string,
  ): Promise<{ comments: TaskComment[] | null; comment?: TaskComment }> => {
    const response = await fetch("/api/admin/crm/tasks", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ id: taskId, comment }),
    })
    if (!response.ok) {
      const reason =
        response.status === 403 ? "You can change only your own comments." : response.status === 404 ? "That comment is no longer there." : fallback
      throw new Error(await responseError(response, reason))
    }
    const result = await response.json().catch(() => ({}))
    return {
      comments: Array.isArray(result?.task?.comments) ? (result.task.comments as TaskComment[]) : null,
      ...(result?.comment ? { comment: result.comment as TaskComment } : {}),
    }
  }

  // The stored comments, on the open drawer and in the list. Only `comments`: the drawer's other fields stay as loaded,
  // so the next form save still compares against what the drawer opened with.
  const showStoredComments = (taskId: string, comments: TaskComment[] | null) => {
    if (!comments) return
    setSelectedTask(prev => (prev && prev.id === taskId ? { ...prev, comments } : prev))
    setTasks(prev => prev.map(t => (t.id === taskId ? { ...t, comments } : t)))
  }

  // Add a comment to the task
  const handleAddComment = async () => {
    if (!newComment.trim() || !selectedTask || !currentUser) return

    // Extract mentions from comment
    const mentionRegex = /@(\w+(?:\s+\w+)?)/g
    const mentions: string[] = []
    let match: RegExpExecArray | null
    while ((match = mentionRegex.exec(newComment)) !== null) {
      // The two words after the @ as a name, then the first alone ("@Name please look").
      const email = getAssigneeEmail(match[1]) ?? getAssigneeEmail(match[1].split(/\s+/)[0])
      if (email && !mentions.includes(email)) mentions.push(email)
    }

    const comment: TaskComment = {
      id: crypto.randomUUID(),
      content: newComment.trim(),
      author_name: currentUser.name,
      author_email: currentUser.email,
      author_avatar: currentUser.picture,
      created_at: new Date().toISOString(),
      mentions,
    }

    // Not saved yet: held here and sent with the create, since nothing can race it.
    if (!selectedTask.id) {
      setSelectedTask({ ...selectedTask, comments: [...(selectedTask.comments || []), comment] })
      setNewComment("")
      setToast({ message: "Comment added (will be saved with task)", type: "success" })
      return
    }

    const taskId = selectedTask.id
    const typed = newComment
    setNewComment("")
    try {
      const stored = await sendCommentOp(taskId, { add: { content: comment.content, mentions } }, "Couldn't save the comment.")
      showStoredComments(taskId, stored.comments)
      setToast({ message: "Comment added", type: "success" })

      if (mentions.length > 0) {
        fetch("/api/admin/crm/notifications", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            taskId,
            taskTitle: selectedTask.title,
            comment: stored.comment ?? comment,
            mentionedEmails: mentions,
          }),
        }).catch(err => console.error("Failed to send notifications:", err))
      }
    } catch (err) {
      // The words come back, so nothing typed is lost.
      setNewComment(typed)
      setToast({ message: err instanceof Error ? err.message : "Couldn't save the comment.", type: "error" })
    }
  }

  // Delete a comment from the task
  const handleDeleteComment = async (commentId: string) => {
    if (!selectedTask || !currentUser) return

    if (!selectedTask.id) {
      setSelectedTask({ ...selectedTask, comments: (selectedTask.comments || []).filter(c => c.id !== commentId) })
      setToast({ message: "Comment deleted", type: "success" })
      return
    }

    const taskId = selectedTask.id
    try {
      const stored = await sendCommentOp(taskId, { delete: { comment_id: commentId } }, "Couldn't delete the comment.")
      showStoredComments(taskId, stored.comments)
      setToast({ message: "Comment deleted", type: "success" })
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Couldn't delete the comment.", type: "error" })
    }
  }

  // Edit an existing comment
  const handleEditComment = async (commentId: string, newContent: string) => {
    if (!selectedTask || !currentUser) return

    if (!selectedTask.id) {
      setSelectedTask({
        ...selectedTask,
        comments: (selectedTask.comments || []).map(c =>
          c.id === commentId ? { ...c, content: newContent, updated_at: new Date().toISOString() } : c
        ),
      })
      setToast({ message: "Comment updated", type: "success" })
      return
    }

    const taskId = selectedTask.id
    try {
      const stored = await sendCommentOp(taskId, { edit: { comment_id: commentId, content: newContent } }, "Couldn't update the comment.")
      showStoredComments(taskId, stored.comments)
      setToast({ message: "Comment updated", type: "success" })
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Couldn't update the comment.", type: "error" })
    }
  }

  return {
    isSavingTask,
    isUploadingFile,
    openTaskModal,
    handleAddTask,
    handleOpenTaskFromNotification,
    handleDeleteTask,
    handleBulkDeleteTasks,
    handleDeleteTeamTasks,
    handleSaveTask,
    handleFileUpload,
    handleRemoveAttachment,
    handleFileDrop,
    handleQuickStatusChange,
    handleUpdateTaskDisposition,
    handleAddLink,
    handleRemoveLink,
    toggleUserTag,
    handleAddComment,
    handleDeleteComment,
    handleEditComment,
  }
}

"use client"

import { AdminRoleGuard } from "@/components/AdminRoleGuard"
import { TodoViews } from "@/components/admin/todo/TodoViews"

// /admin/todo — To do, the one work area (founder, 2026-12-08: "Approve"): Mine, everything waiting on the viewer
// (drafts to approve, arrivals to decide and the tasks assigned to them, whoever opened them), and All tasks
// (?view=all), every task as one list. First in the sidebar and the first screen after sign-in (founder, 2026-11-17).
// A view over the approval records, the People Inbox and crm_tasks, never a store of its own. /admin/tasks redirects
// here, to All tasks. Display Standard §3.14 (Provisional).

export default function TodoPage() {
  return (
    <AdminRoleGuard allowedRoles={["full_admin", "crm_only", "intern"]}>
      <TodoViews />
    </AdminRoleGuard>
  )
}

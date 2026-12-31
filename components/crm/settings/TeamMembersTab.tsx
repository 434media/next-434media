"use client"

import { useEffect, useState } from "react"
import {
  Loader2,
  Plus,
  Trash2,
  ShieldCheck,
  Shield,
  User as UserIcon,
  AlertTriangle,
  CheckCircle2,
  XCircle,
} from "lucide-react"
import { SQUAD_LABELS, type SquadKey, type CurrentUser } from "../types"
import { DetailDrawer } from "@/components/admin/DetailDrawer"
import { withStepUp } from "@/components/admin/agents/step-up"

type AdminRole = "crm_super_admin" | "full_admin" | "crm_only" | "intern"

interface TeamMember {
  id: string
  name: string
  firstName?: string
  lastName?: string
  phone?: string
  squad?: SquadKey | null
  email: string
  isActive: boolean
  role: AdminRole
  created_at: string
  updated_at: string
  sessions_valid_after?: string
}

const ROLE_LABELS: Record<AdminRole, { label: string; color: string }> = {
  crm_super_admin: { label: "Super Admin", color: "bg-amber-50 text-amber-700 border-amber-200" },
  full_admin: { label: "Full Admin", color: "bg-blue-50 text-blue-700 border-blue-200" },
  crm_only: { label: "CRM Only", color: "bg-neutral-100 text-neutral-600 border-neutral-200" },
  intern: { label: "Intern", color: "bg-emerald-50 text-emerald-700 border-emerald-200" },
}

export function TeamMembersTab({ currentUser }: { currentUser: CurrentUser }) {
  const [members, setMembers] = useState<TeamMember[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<{ message: string; type: "success" | "error" } | null>(null)
  const [showAddForm, setShowAddForm] = useState(false)
  const [newMember, setNewMember] = useState({ name: "", email: "", role: "crm_only" as AdminRole })
  const [savingNew, setSavingNew] = useState(false)
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [editing, setEditing] = useState<TeamMember | null>(null)
  const [editForm, setEditForm] = useState<{ firstName: string; lastName: string; phone: string; squad: SquadKey | "" }>({
    firstName: "",
    lastName: "",
    phone: "",
    squad: "",
  })
  const [savingEdit, setSavingEdit] = useState(false)

  const refresh = async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/api/admin/team-members")
      const body = await res.json()
      if (!res.ok || !body.success) throw new Error(body.error ?? "Failed to load team members")
      setMembers(body.data as TeamMember[])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    refresh()
  }, [])

  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(null), 3500)
      return () => clearTimeout(t)
    }
  }, [toast])

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newMember.name.trim()) {
      setToast({ message: "Name is required", type: "error" })
      return
    }
    setSavingNew(true)
    try {
      // Only the founder's own session is asked for Touch ID (lib/founder-step-up.ts); the server decides.
      const res = await withStepUp(() => fetch("/api/admin/team-members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(newMember),
      }))
      const body = await res.json()
      if (!res.ok || !body.success) throw new Error(body.error ?? "Failed to add member")
      setNewMember({ name: "", email: "", role: "crm_only" })
      setShowAddForm(false)
      setToast({ message: `Added ${body.data.name}`, type: "success" })
      await refresh()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Failed to add member", type: "error" })
    } finally {
      setSavingNew(false)
    }
  }

  const handleRoleChange = async (member: TeamMember, role: AdminRole) => {
    setPendingId(member.id)
    try {
      const res = await withStepUp(() => fetch("/api/admin/team-members", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: member.id, role }),
      }))
      const body = await res.json()
      if (!res.ok || !body.success) throw new Error(body.error ?? "Failed to update role")
      setToast({ message: `${member.name} → ${ROLE_LABELS[role].label}`, type: "success" })
      await refresh()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Failed to update role", type: "error" })
    } finally {
      setPendingId(null)
    }
  }

  const handleToggleActive = async (member: TeamMember) => {
    const action = member.isActive ? "deactivate" : "reactivate"
    if (member.isActive && !confirm(`Deactivate ${member.name}? They'll lose CRM access.`)) return
    setPendingId(member.id)
    try {
      const res = await withStepUp(() => fetch("/api/admin/team-members", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: member.id, isActive: !member.isActive }),
      }))
      const body = await res.json()
      if (!res.ok || !body.success) throw new Error(body.error ?? `Failed to ${action} member`)
      setToast({ message: `${member.name} ${action}d`, type: "success" })
      await refresh()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : `Failed to ${action} member`, type: "error" })
    } finally {
      setPendingId(null)
    }
  }

  const handleDelete = async (member: TeamMember) => {
    if (!confirm(`Permanently delete ${member.name}? This removes the row entirely. Past assignments keep their name; they just won't appear in assignee pickers. Use Deactivate instead if you might restore them.`)) return
    setPendingId(member.id)
    try {
      const res = await withStepUp(() => fetch(`/api/admin/team-members?id=${member.id}`, { method: "DELETE" }))
      const body = await res.json()
      if (!res.ok || !body.success) throw new Error(body.error ?? "Failed to delete member")
      setToast({ message: `Deleted ${member.name}`, type: "success" })
      await refresh()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Failed to delete member", type: "error" })
    } finally {
      setPendingId(null)
    }
  }

  // Ends every session the member has open, on every device; they stay on the team and can sign in again
  // (security log ADM-3). Super admins only: the API refuses anyone else.
  const handleSignOutEverywhere = async (member: TeamMember) => {
    const self = isSelf(member)
    const warning = self
      ? "Sign yourself out on every device, including this one? You will need to sign in again."
      : `Sign ${member.name} out on every device? They stay on the team and can sign in again.`
    if (!confirm(warning)) return
    setPendingId(member.id)
    try {
      const res = await fetch("/api/admin/team-members", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: member.id, signOutEverywhere: true }),
      })
      const body = await res.json()
      if (!res.ok || !body.success) throw new Error(body.error ?? "Failed to sign out everywhere")
      if (self) {
        window.location.href = "/admin"
        return
      }
      setToast({ message: `${member.name} is signed out everywhere (within a minute)`, type: "success" })
      setEditing((e) => (e && e.id === member.id ? { ...e, sessions_valid_after: body.sessions_valid_after } : e))
      await refresh()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Failed to sign out everywhere", type: "error" })
    } finally {
      setPendingId(null)
    }
  }

  const openEdit = (member: TeamMember) => {
    setEditing(member)
    setEditForm({
      firstName: member.firstName ?? "",
      lastName: member.lastName ?? "",
      phone: member.phone ?? "",
      squad: member.squad ?? "",
    })
  }

  const handleSaveEdit = async () => {
    if (!editing) return
    setSavingEdit(true)
    try {
      const res = await fetch("/api/admin/team-members", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: editing.id,
          firstName: editForm.firstName,
          lastName: editForm.lastName,
          phone: editForm.phone,
          squad: editForm.squad === "" ? null : editForm.squad,
        }),
      })
      const body = await res.json()
      if (!res.ok || !body.success) throw new Error(body.error ?? "Failed to save profile")
      setToast({ message: "Profile updated", type: "success" })
      setEditing(null)
      await refresh()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Failed to save profile", type: "error" })
    } finally {
      setSavingEdit(false)
    }
  }

  const isSelf = (member: TeamMember) => member.email.toLowerCase() === currentUser.email.toLowerCase()

  return (
    <div className="space-y-4">
      {toast && (
        <div
          className={`flex items-center gap-2 p-3 rounded-lg border text-[13px] font-medium ${
            toast.type === "success"
              ? "bg-emerald-50 border-emerald-200 text-emerald-800"
              : "bg-red-50 border-red-200 text-red-800"
          }`}
        >
          {toast.type === "success" ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
          <span>{toast.message}</span>
        </div>
      )}

      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-neutral-900">Team Members</h2>
          <p className="text-[12px] text-neutral-500">
            {loading ? "Loading…" : `${members.length} ${members.length === 1 ? "member" : "members"}`}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowAddForm((v) => !v)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-neutral-900 text-white text-[12px] font-semibold hover:bg-neutral-800"
        >
          <Plus className="w-3.5 h-3.5" />
          Add member
        </button>
      </div>

      {showAddForm && (
        <form
          onSubmit={handleAddMember}
          className="bg-white border border-neutral-200 rounded-lg p-4 space-y-3"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
                Name *
              </label>
              <input
                type="text"
                value={newMember.name}
                onChange={(e) => setNewMember((m) => ({ ...m, name: e.target.value }))}
                className="w-full px-3 py-2 text-sm bg-white border border-neutral-200/70 rounded-md focus:outline-none focus:border-neutral-400"
                placeholder="Full name"
                required
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
                Email
              </label>
              <input
                type="email"
                value={newMember.email}
                onChange={(e) => setNewMember((m) => ({ ...m, email: e.target.value }))}
                className="w-full px-3 py-2 text-sm bg-white border border-neutral-200/70 rounded-md focus:outline-none focus:border-neutral-400"
                placeholder="name@434media.com"
              />
            </div>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
              Role
            </label>
            <select
              value={newMember.role}
              onChange={(e) => setNewMember((m) => ({ ...m, role: e.target.value as AdminRole }))}
              className="w-full px-3 py-2 text-sm bg-white border border-neutral-200/70 rounded-md focus:outline-none focus:border-neutral-400"
            >
              <option value="crm_only">CRM Only</option>
              <option value="full_admin">Full Admin</option>
              <option value="crm_super_admin">Super Admin</option>
              <option value="intern">Intern</option>
            </select>
          </div>
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="px-3 py-1.5 rounded-md text-[12px] font-medium text-neutral-600 hover:text-neutral-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingNew}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-neutral-900 text-white text-[12px] font-semibold hover:bg-neutral-800 disabled:opacity-50"
            >
              {savingNew ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              Add
            </button>
          </div>
        </form>
      )}

      {error && (
        <div className="flex items-start gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[13px]">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-12 text-neutral-400">
          <Loader2 className="w-5 h-5 animate-spin mr-2" />
          Loading members…
        </div>
      ) : (
        <div className="bg-white border border-neutral-200 rounded-lg divide-y divide-neutral-100">
          {members.map((member) => {
            const roleCfg = ROLE_LABELS[member.role] ?? ROLE_LABELS.crm_only
            const self = isSelf(member)
            return (
              <div
                key={member.id}
                onClick={() => openEdit(member)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    openEdit(member)
                  }
                }}
                title="Edit profile"
                className={`flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-neutral-50 transition-colors ${member.isActive ? "" : "opacity-60"}`}
              >
                <div className="shrink-0 w-8 h-8 rounded-full bg-neutral-100 text-neutral-500 flex items-center justify-center">
                  {member.role === "crm_super_admin" ? (
                    <ShieldCheck className="w-4 h-4 text-amber-600" />
                  ) : member.role === "full_admin" ? (
                    <Shield className="w-4 h-4 text-blue-600" />
                  ) : (
                    <UserIcon className="w-4 h-4" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-semibold text-neutral-900 truncate">
                      {member.name}
                    </span>
                    {self && (
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
                        you
                      </span>
                    )}
                    {!member.isActive && (
                      <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-neutral-100 text-neutral-500 uppercase tracking-wider">
                        Inactive
                      </span>
                    )}
                  </div>
                  <div className="text-[12px] text-neutral-500 truncate">{member.email || "—"}</div>
                </div>

                <select
                  value={member.role}
                  disabled={pendingId === member.id || self}
                  onChange={(e) => handleRoleChange(member, e.target.value as AdminRole)}
                  onClick={(e) => e.stopPropagation()}
                  title={self ? "You cannot change your own role" : undefined}
                  className={`px-2 py-1 text-[11px] font-medium rounded border ${roleCfg.color} disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  <option value="crm_only">CRM Only</option>
                  <option value="full_admin">Full Admin</option>
                  <option value="crm_super_admin">Super Admin</option>
                  <option value="intern">Intern</option>
                </select>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    handleToggleActive(member)
                  }}
                  disabled={pendingId === member.id || self}
                  title={self ? "You cannot deactivate yourself" : member.isActive ? "Deactivate" : "Reactivate"}
                  className="text-[11px] font-medium text-neutral-500 hover:text-neutral-900 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {pendingId === member.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : member.isActive ? (
                    "Deactivate"
                  ) : (
                    "Reactivate"
                  )}
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    handleDelete(member)
                  }}
                  disabled={pendingId === member.id || self}
                  title={self ? "You cannot delete yourself" : "Delete"}
                  className="text-neutral-300 hover:text-red-500 disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )
          })}
          {members.length === 0 && (
            <div className="px-4 py-8 text-center text-[13px] text-neutral-400">
              No team members yet. Click "Add member" to add the first one.
            </div>
          )}
        </div>
      )}

      <DetailDrawer
        open={!!editing}
        onClose={() => setEditing(null)}
        title="Edit profile"
        subtitle={editing?.email || undefined}
        width="md"
        badge={
          editing ? (
            <span
              className={`px-1.5 py-0.5 text-[10px] font-semibold rounded border ${
                (ROLE_LABELS[editing.role] ?? ROLE_LABELS.crm_only).color
              }`}
            >
              {(ROLE_LABELS[editing.role] ?? ROLE_LABELS.crm_only).label}
            </span>
          ) : undefined
        }
        footer={
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="px-3 py-1.5 rounded-md text-[12px] font-medium text-neutral-600 hover:text-neutral-900"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSaveEdit}
              disabled={savingEdit}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-neutral-900 text-white text-[12px] font-semibold hover:bg-neutral-800 disabled:opacity-50"
            >
              {savingEdit && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Save
            </button>
          </div>
        }
      >
        {editing && (
          <div className="px-4 sm:px-5 py-4 space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
                  First name
                </label>
                <input
                  type="text"
                  value={editForm.firstName}
                  onChange={(e) => setEditForm((f) => ({ ...f, firstName: e.target.value }))}
                  className="w-full px-3 py-2 text-sm bg-white border border-neutral-200/70 rounded-md focus:outline-none focus:border-neutral-400"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
                  Last name
                </label>
                <input
                  type="text"
                  value={editForm.lastName}
                  onChange={(e) => setEditForm((f) => ({ ...f, lastName: e.target.value }))}
                  className="w-full px-3 py-2 text-sm bg-white border border-neutral-200/70 rounded-md focus:outline-none focus:border-neutral-400"
                />
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
                Squad
              </label>
              <select
                value={editForm.squad}
                onChange={(e) => setEditForm((f) => ({ ...f, squad: e.target.value as SquadKey | "" }))}
                className="w-full px-3 py-2 text-sm bg-white border border-neutral-200/70 rounded-md focus:outline-none focus:border-neutral-400"
              >
                <option value="">Unassigned</option>
                {(Object.keys(SQUAD_LABELS) as SquadKey[]).map((k) => (
                  <option key={k} value={k}>
                    {SQUAD_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
                Phone <span className="text-neutral-300 normal-case">(optional)</span>
              </label>
              <input
                type="tel"
                value={editForm.phone}
                onChange={(e) => setEditForm((f) => ({ ...f, phone: e.target.value }))}
                className="w-full px-3 py-2 text-sm bg-white border border-neutral-200/70 rounded-md focus:outline-none focus:border-neutral-400"
              />
            </div>
            <div className="pt-3 border-t border-neutral-200/70">
              <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wider mb-1">
                Sessions
              </label>
              <p className="text-[12px] text-neutral-500 mb-2">
                Ends every session {isSelf(editing) ? "you have" : "they have"} open, on every device, for a lost laptop
                or a stolen sign-in. {isSelf(editing) ? "You stay" : "They stay"} on the team and can sign in again.
                {editing.sessions_valid_after && (
                  <> Last used {new Date(editing.sessions_valid_after).toLocaleString()}.</>
                )}
              </p>
              <button
                type="button"
                onClick={() => handleSignOutEverywhere(editing)}
                disabled={pendingId === editing.id}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-red-200 text-red-700 text-[12px] font-semibold hover:bg-red-50 disabled:opacity-50"
              >
                {pendingId === editing.id && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Sign out everywhere
              </button>
            </div>
          </div>
        )}
      </DetailDrawer>
    </div>
  )
}

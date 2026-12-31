import { NextResponse } from "next/server"
import { getDb } from "@/lib/firebase-admin"
import {
  getSession,
  isAuthorizedAdmin,
  isCrmSuperAdmin,
  forgetRosterDecision,
  ownerEmails,
  type AdminRole,
} from "@/lib/auth"
import type { SquadKey } from "@/components/crm/types"
import { normalizeTeamMemberEmail } from "@/lib/team-member-email"
import { teamEditNeedsStepUp } from "@/lib/founder-step-up"
import { requireStepUpIfFounder } from "@/lib/founder-step-up-server"

const TEAM_MEMBERS_COLLECTION = "crm_team_members"
const VALID_ROLES = ["crm_super_admin", "full_admin", "crm_only", "intern"]
const VALID_SQUADS = ["domain", "build", "story_media", "gtm", "analytics"]

export interface TeamMember {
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
  /** Set by "Sign out everywhere" (security log ADM-3): sessions signed in at or before it are refused. */
  sessions_valid_after?: string
}

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}

async function requireSuperAdmin() {
  const auth = await requireAdmin()
  if ("error" in auth) return auth
  const ok = await isCrmSuperAdmin(auth.session.email)
  if (!ok) return { error: "Forbidden: Super admin required", status: 403 as const }
  return auth
}

/**
 * Silent backfill: ensure the owners (ADMIN_OWNER_EMAILS) have
 * `role: "crm_super_admin"` in Firestore. Runs after every roster change (POST,
 * PATCH, DELETE), never on a read; idempotent. It keeps the list right, not the
 * access: an owner signs in as a super admin with no record at all (lib/auth.ts).
 * A missing record is created with the address's local part as its name,
 * to be corrected in settings; an existing name is left alone.
 */
async function ensureSuperAdminBackfill(): Promise<{ promoted: string[]; renamed: string[] }> {
  const db = getDb()
  const promoted: string[] = []
  const renamed: string[] = []
  for (const email of ownerEmails()) {
    const snap = await db
      .collection(TEAM_MEMBERS_COLLECTION)
      .where("email", "==", email)
      .limit(1)
      .get()
    if (snap.empty) {
      await db.collection(TEAM_MEMBERS_COLLECTION).add({
        name: email.split("@")[0],
        email,
        isActive: true,
        role: "crm_super_admin",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      promoted.push(email)
      continue
    }
    const doc = snap.docs[0]
    const data = doc.data()
    const updates: Record<string, unknown> = {}
    if (data.role !== "crm_super_admin") {
      updates.role = "crm_super_admin"
      promoted.push(email)
    }
    if (Object.keys(updates).length > 0) {
      updates.updated_at = new Date().toISOString()
      await doc.ref.update(updates)
    }
  }
  return { promoted, renamed }
}

/** The backfill after a roster change. Best effort: the change already stands and never fails for it. */
async function restoreOwners(): Promise<void> {
  await ensureSuperAdminBackfill().catch((err) =>
    console.error("[team-members] backfill failed (continuing):", err),
  )
}

// GET — Fetch all team members. Open to any authenticated admin. Reads only.
export async function GET() {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }

    const db = getDb()
    const snapshot = await db.collection(TEAM_MEMBERS_COLLECTION).orderBy("name", "asc").get()
    const members: TeamMember[] = snapshot.docs.map((doc) => ({
      id: doc.id,
      ...(doc.data() as Omit<TeamMember, "id">),
      // Default any missing role to "crm_only" so the UI never sees undefined
      role: (doc.data().role as AdminRole) ?? "crm_only",
    }))

    return NextResponse.json({ success: true, data: members })
  } catch (error) {
    console.error("Error fetching team members:", error)
    return NextResponse.json(
      { success: false, error: "Failed to fetch team members" },
      { status: 500 },
    )
  }
}

// POST — Add a team member. Super-admin only.
export async function POST(request: Request) {
  try {
    const authResult = await requireSuperAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }

    // The founder's own session confirms with Touch ID before admin access changes; another super admin is asked nothing.
    const step = await requireStepUpIfFounder("team-access", "POST /api/admin/team-members", authResult.session)
    if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })

    const body = await request.json()
    const { name, email, role } = body as { name?: string; email?: string; role?: AdminRole }

    if (!name?.trim()) {
      return NextResponse.json(
        { success: false, error: "Name is required" },
        { status: 400 },
      )
    }

    const checkedEmail = normalizeTeamMemberEmail(email)
    if ("error" in checkedEmail) {
      return NextResponse.json({ success: false, error: checkedEmail.error }, { status: 400 })
    }
    const trimmedEmail = checkedEmail.email

    const db = getDb()
    if (trimmedEmail) {
      const existing = await db
        .collection(TEAM_MEMBERS_COLLECTION)
        .where("email", "==", trimmedEmail)
        .limit(1)
        .get()
      if (!existing.empty) {
        return NextResponse.json(
          { success: false, error: `A member with email ${trimmedEmail} already exists` },
          { status: 409 },
        )
      }
    }

    const now = new Date().toISOString()
    const newMember = {
      name: name.trim(),
      email: trimmedEmail,
      isActive: true,
      role: (role && VALID_ROLES.includes(role) ? role : "crm_only") as AdminRole,
      created_at: now,
      updated_at: now,
    }

    const docRef = await db.collection(TEAM_MEMBERS_COLLECTION).add(newMember)
    await restoreOwners()

    return NextResponse.json({
      success: true,
      data: { id: docRef.id, ...newMember },
    })
  } catch (error) {
    console.error("Error creating team member:", error)
    return NextResponse.json(
      { success: false, error: "Failed to create team member" },
      { status: 500 },
    )
  }
}

// DELETE — Soft-delete a team member. Super-admin only. Cannot delete self.
export async function DELETE(request: Request) {
  try {
    const authResult = await requireSuperAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }

    const step = await requireStepUpIfFounder("team-access", "DELETE /api/admin/team-members", authResult.session)
    if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })

    const { searchParams } = new URL(request.url)
    const id = searchParams.get("id")
    if (!id) {
      return NextResponse.json(
        { success: false, error: "Member ID is required" },
        { status: 400 },
      )
    }

    const db = getDb()
    const doc = await db.collection(TEAM_MEMBERS_COLLECTION).doc(id).get()
    if (!doc.exists) {
      return NextResponse.json({ success: false, error: "Member not found" }, { status: 404 })
    }
    const memberEmail = (doc.data()?.email as string | undefined)?.toLowerCase()
    if (memberEmail && memberEmail === authResult.session.email.toLowerCase()) {
      return NextResponse.json(
        { success: false, error: "You cannot delete your own account" },
        { status: 400 },
      )
    }

    // Hard delete — actually remove the row. Assignments reference the assignee
    // by name string (not this doc id), so removing a member orphans no records;
    // historical "assigned to X" labels stay intact, the name just drops out of
    // future pickers. Deactivate (PATCH isActive:false) is the reversible path.
    // An owner (ADMIN_OWNER_EMAILS) is re-created at once by the backfill, so
    // they cannot be permanently removed by design.
    await db.collection(TEAM_MEMBERS_COLLECTION).doc(id).delete()
    await restoreOwners()
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Error deleting team member:", error)
    return NextResponse.json(
      { success: false, error: "Failed to delete team member" },
      { status: 500 },
    )
  }
}

// PATCH — Update a team member. Super-admin only. Cannot demote self from super-admin.
// `{ id, signOutEverywhere: true }` ends every session the member has open now, on every device (security log ADM-3):
// it stamps `sessions_valid_after`, which getSession checks on its roster re-check. The member stays on the roster
// and can sign in again. Applies on this server instance at once and on the others within a minute.
// It returns before any other field is read into the update, so a role sent with it is never applied.
export async function PATCH(request: Request) {
  try {
    const authResult = await requireSuperAdmin()
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status })
    }

    const body = await request.json()
    const { id, name, email, isActive, role, firstName, lastName, phone, squad, signOutEverywhere } = body as {
      id?: string
      signOutEverywhere?: boolean
      name?: string
      email?: unknown
      isActive?: boolean
      role?: AdminRole
      firstName?: string
      lastName?: string
      phone?: string
      squad?: SquadKey | null
    }

    if (!id) {
      return NextResponse.json(
        { success: false, error: "Member ID is required" },
        { status: 400 },
      )
    }

    // A role, an address or a reactivation: the founder's own session confirms with Touch ID. Sign out everywhere, a
    // deactivation and a profile edit never wait (teamEditNeedsStepUp).
    if (teamEditNeedsStepUp({ signOutEverywhere, role, email, isActive })) {
      const step = await requireStepUpIfFounder("team-access", "PATCH /api/admin/team-members", authResult.session)
      if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })
    }

    const db = getDb()
    const doc = await db.collection(TEAM_MEMBERS_COLLECTION).doc(id).get()
    if (!doc.exists) {
      return NextResponse.json({ success: false, error: "Member not found" }, { status: 404 })
    }

    const existing = doc.data() as TeamMember
    const targetEmail = (existing.email || "").toLowerCase()
    const isSelf = targetEmail && targetEmail === authResult.session.email.toLowerCase()

    // Hard-prevent self-demotion / self-deactivation. The other super-admin
    // can always make these changes if needed.
    if (isSelf) {
      if (role !== undefined && role !== "crm_super_admin") {
        return NextResponse.json(
          {
            success: false,
            error: "You cannot demote yourself. Ask the other super-admin to do it.",
          },
          { status: 400 },
        )
      }
      if (isActive === false) {
        return NextResponse.json(
          { success: false, error: "You cannot deactivate your own account" },
          { status: 400 },
        )
      }
    }

    if (signOutEverywhere === true) {
      const at = new Date().toISOString()
      await db.collection(TEAM_MEMBERS_COLLECTION).doc(id).update({ sessions_valid_after: at, updated_at: at })
      if (targetEmail) forgetRosterDecision(targetEmail)
      console.warn(`[PATCH /api/admin/team-members] ${authResult.session.email} signed ${targetEmail || id} out everywhere at ${at}`)
      return NextResponse.json({ success: true, sessions_valid_after: at })
    }

    const updates: Partial<TeamMember> = { updated_at: new Date().toISOString() }
    if (name !== undefined) updates.name = name.trim()
    if (email !== undefined) {
      // Held to the rule members are created under (security log ADM-11): the workspace domain, and one record per
      // address. A second record for an address would lock its owner out, since sign-in refuses duplicates.
      const checkedEmail = normalizeTeamMemberEmail(email, { required: true })
      if ("error" in checkedEmail) {
        return NextResponse.json({ success: false, error: checkedEmail.error }, { status: 400 })
      }
      if (checkedEmail.email !== targetEmail) {
        const clash = await db
          .collection(TEAM_MEMBERS_COLLECTION)
          .where("email", "==", checkedEmail.email)
          .limit(1)
          .get()
        if (!clash.empty) {
          return NextResponse.json(
            { success: false, error: `A member with email ${checkedEmail.email} already exists` },
            { status: 409 },
          )
        }
      }
      updates.email = checkedEmail.email
    }
    if (isActive !== undefined) updates.isActive = isActive
    if (role !== undefined) {
      if (!VALID_ROLES.includes(role)) {
        return NextResponse.json(
          { success: false, error: `Invalid role: ${role}` },
          { status: 400 },
        )
      }
      updates.role = role
    }
    if (firstName !== undefined) updates.firstName = firstName.trim()
    if (lastName !== undefined) updates.lastName = lastName.trim()
    if (phone !== undefined) updates.phone = phone.trim()
    if (squad !== undefined) {
      if (squad !== null && !VALID_SQUADS.includes(squad)) {
        return NextResponse.json(
          { success: false, error: `Invalid squad: ${squad}` },
          { status: 400 },
        )
      }
      updates.squad = squad
    }
    // Keep `name` consistent with first/last (the rest of the app reads `name`):
    // when either name part is edited, recompose the display name from them.
    if (firstName !== undefined || lastName !== undefined) {
      const fn = (firstName ?? existing.firstName ?? "").trim()
      const ln = (lastName ?? existing.lastName ?? "").trim()
      const composed = [fn, ln].filter(Boolean).join(" ").trim()
      if (composed) updates.name = composed
    }

    await db.collection(TEAM_MEMBERS_COLLECTION).doc(id).update(updates)
    await restoreOwners()
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Error updating team member:", error)
    return NextResponse.json(
      { success: false, error: "Failed to update team member" },
      { status: 500 },
    )
  }
}

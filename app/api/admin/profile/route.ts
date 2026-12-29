import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { getSession, getSessionWithExpiry, setSession, isAuthorizedAdmin, withProfileChanges } from "@/lib/auth"
import { getDb } from "@/lib/firebase-admin"
import { rosterNames } from "@/lib/firestore-team-members"
import { nameKey } from "@/lib/next-owner"
import { nameRefusal } from "@/lib/team-member-email"

const TEAM_MEMBERS_COLLECTION = "crm_team_members"

// GET - Get current user's profile
export async function GET() {
  try {
    const session = await getSession()

    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    if (!isAuthorizedAdmin(session.email)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const db = getDb()
    const normalizedEmail = session.email.toLowerCase()

    // Find team member by email
    const snapshot = await db
      .collection(TEAM_MEMBERS_COLLECTION)
      .where("email", "==", normalizedEmail)
      .limit(1)
      .get()

    if (snapshot.empty) {
      // User exists in session but not in team members (shouldn't happen normally)
      return NextResponse.json({
        success: true,
        profile: {
          email: session.email,
          name: session.name,
          picture: session.picture,
          isTeamMember: false,
        },
      })
    }

    const doc = snapshot.docs[0]
    const memberData = doc.data()

    return NextResponse.json({
      success: true,
      profile: {
        id: doc.id,
        email: memberData.email,
        name: memberData.name,
        picture: memberData.picture || session.picture,
        isTeamMember: true,
        isActive: memberData.isActive,
        created_at: memberData.created_at,
      },
    })
  } catch (error) {
    console.error("Error fetching profile:", error)
    return NextResponse.json(
      { error: "Failed to fetch profile" },
      { status: 500 }
    )
  }
}

// PATCH - Update current user's profile (name and/or picture)
export async function PATCH(request: NextRequest) {
  try {
    // The session with its signed expiry: the re-issue below keeps that expiry, so a profile edit cannot extend a
    // session (security log ADM-13 follow-up).
    const current = await getSessionWithExpiry()
    const session = current?.user

    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    if (!isAuthorizedAdmin(session.email)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const body = await request.json()
    const { name, picture } = body

    // Validate name if provided
    if (name !== undefined && (typeof name !== "string" || name.trim().length < 2)) {
      return NextResponse.json(
        { error: "Name must be at least 2 characters" },
        { status: 400 }
      )
    }

    // Validate picture URL if provided
    if (picture !== undefined && picture !== null && typeof picture !== "string") {
      return NextResponse.json(
        { error: "Invalid picture URL" },
        { status: 400 }
      )
    }

    const db = getDb()
    const normalizedEmail = session.email.toLowerCase()
    const now = new Date().toISOString()

    // Build update object
    const updates: Record<string, string> = { updated_at: now }
    if (name !== undefined) updates.name = name.trim()
    if (picture !== undefined) updates.picture = picture || ""

    // Find team member by email
    const snapshot = await db
      .collection(TEAM_MEMBERS_COLLECTION)
      .where("email", "==", normalizedEmail)
      .limit(1)
      .get()

    // Only an existing roster record is updated. A profile edit never creates one: a record made here carried no role
    // (security log ADM-13), and roster membership is managed in admin settings. With no record (an owner who is not
    // on the roster), the change applies to the session only.
    // A deactivated member's open session cannot edit the profile or be re-issued.
    if (!snapshot.empty && snapshot.docs[0].data().isActive === false) {
      return NextResponse.json({ error: "Forbidden: this account is deactivated" }, { status: 403 })
    }
    // CRM records name people by display name, so no one takes a name another person on the roster has. The page sends
    // the name with every save: one that does not change is not asked about.
    const heldName = snapshot.empty ? session.name : snapshot.docs[0].data().name
    if (name !== undefined && nameKey(name) !== nameKey(String(heldName ?? ""))) {
      const refusal = nameRefusal(await rosterNames(), name, normalizedEmail)
      if (refusal) return NextResponse.json({ error: refusal }, { status: 409 })
    }
    if (!snapshot.empty) {
      const docId = snapshot.docs[0].id
      await db.collection(TEAM_MEMBERS_COLLECTION).doc(docId).update(updates)
    }

    // Get the final name and picture values
    const finalName = name?.trim() || session.name
    const finalPicture = picture !== undefined ? picture : session.picture

    // Re-issue the session with the same role, provider and verified flag (security log ADM-13): re-issuing without
    // the role signed the user out.
    await setSession(withProfileChanges(session, { name: finalName, picture: finalPicture }), {
      keepExpiresAt: current?.expiresAt,
    })

    return NextResponse.json({
      success: true,
      message: "Profile updated successfully",
      profile: {
        email: session.email,
        name: finalName,
        picture: finalPicture,
      },
    })
  } catch (error) {
    console.error("Error updating profile:", error)
    return NextResponse.json(
      { error: "Failed to update profile" },
      { status: 500 }
    )
  }
}

import { getDb } from "./firebase-admin"
import { memberEmailByName, membersNamed, type NamedMember } from "./team-member-email"
import { CRM_COLLECTIONS } from "../types/crm-types"

/**
 * The address of the active team member a display name means (a content post's `user`), from the live roster. Null when
 * no active person has the name, when two do (never a guess), and when the roster cannot be read: every caller is
 * best effort, so this never throws. Not cached: a deactivated person stops getting mail at once.
 */
export async function activeMemberEmail(name: string | undefined): Promise<string | null> {
  if (!name?.trim()) return null
  try {
    const snap = await getDb().collection(CRM_COLLECTIONS.TEAM_MEMBERS).get()
    // Active unless switched off, as sign-in reads it (lib/auth.ts decideRosterSignIn).
    const active = snap.docs.map((d) => d.data() as NamedMember & { isActive?: unknown }).filter((m) => m.isActive !== false)
    const people = membersNamed(active, name).length
    // No name or address in the log.
    if (people > 1) console.warn(`[team-members] an assignee's name matches ${people} active people; no email used`)
    return memberEmailByName(active, name)
  } catch (error) {
    console.error("[team-members] the roster could not be read; no email used:", error)
    return null
  }
}

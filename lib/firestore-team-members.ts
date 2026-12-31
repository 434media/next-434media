import { getDb } from "./firebase-admin"
import type { RecordOwner } from "./admin-roles"
import { memberEmailByName, membersNamed, normalizeTeamMemberEmail, rosterNameOf, type NamedMember } from "./team-member-email"
import { CRM_COLLECTIONS } from "../types/crm-types"

/** The active people on the live roster. Active unless switched off, as sign-in reads it (lib/auth.ts decideRosterSignIn). */
async function activeMembers(): Promise<NamedMember[]> {
  const snap = await getDb().collection(CRM_COLLECTIONS.TEAM_MEMBERS).get()
  return snap.docs.map((d) => d.data() as NamedMember & { isActive?: unknown }).filter((m) => m.isActive !== false)
}

/**
 * The addresses a staff notice may go to: one for each active person, on the workspace domain, in lower case. A record
 * whose address is not exactly one address gives none. Throws when the roster cannot be read. Not cached.
 */
export async function activeMemberAddresses(): Promise<Set<string>> {
  const addresses = (await activeMembers()).map((m) => normalizeTeamMemberEmail(m.email)).map((r) => ("email" in r ? r.email : ""))
  return new Set(addresses.filter((a) => /^[^\s@,;<>"]+@[^\s@,;<>"]+$/.test(a)))
}

/**
 * The address of the active team member a display name means (a content post's `user`), from the live roster. Null when
 * no active person has the name, when two do (never a guess), and when the roster cannot be read: every caller is
 * best effort, so this never throws. Not cached: a deactivated person stops getting mail at once.
 */
export async function activeMemberEmail(name: string | undefined): Promise<string | null> {
  if (!name?.trim()) return null
  try {
    const active = await activeMembers()
    const people = membersNamed(active, name).length
    // No name or address in the log.
    if (people > 1) console.warn(`[team-members] an assignee's name matches ${people} active people; no email used`)
    return memberEmailByName(active, name)
  } catch (error) {
    console.error("[team-members] the roster could not be read; no email used:", error)
    return null
  }
}

/** Every roster record's name and address, inactive ones too. Throws when the roster cannot be read. */
export async function rosterNames(): Promise<NamedMember[]> {
  const snap = await getDb().collection(CRM_COLLECTIONS.TEAM_MEMBERS).get()
  return snap.docs.map((d) => d.data() as NamedMember)
}

/**
 * Who the person signed in with this address is to a record's owner fields (ownsRecord, lib/admin-roles.ts): the address,
 * and the name the roster gives it when no one else has that name. Never the session's own name: that comes from the
 * sign-in provider or the profile page, so the person chooses it. An unreadable roster leaves the address alone.
 */
export async function recordOwnerOf(session: { email: string }): Promise<RecordOwner> {
  try {
    return { email: session.email, rosterName: rosterNameOf(await rosterNames(), session.email) }
  } catch (error) {
    console.error("[team-members] the roster could not be read; ownership goes by address alone:", error)
    return { email: session.email, rosterName: null }
  }
}

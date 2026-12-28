/**
 * Per-person permissions for the 434 connector (434 build sequence V1 item 4, "the connector, widened": "per-person
 * permissions"; founder approval of slice 1, 2026-11-17).
 *
 * No new store. A person's skills are entries in the roster's existing `crm_team_members.permissions` array, beside
 * the "content" permission already there (lib/auth.ts CONTENT_PERMISSION): `skill:<name>`, where `<name>` is a skill in
 * the catalog (434-context `03 Skills/skills-index.json`). The roster is read on every call, so removing an entry or
 * deactivating the person takes effect on their next call.
 *
 * Least privilege: an entry naming a skill the catalog does not hold grants nothing, and no entry grants another. Only
 * the owner holds every catalog skill. Everyone else, super admins included, holds only the skills named in their own
 * `skill:<name>` entries: a role grants nothing (founder, 2026-11-30, "approve"; Connector SOP §5; Polí slice 2).
 * The owner is an address in ADMIN_OWNER_EMAILS (lib/auth.ts isOwnerEmail) or the founder's (ADMIN_FOUNDER_EMAIL).
 *
 * Pure apart from `readRosterRecord`.
 */
import { isOwnerEmail, type RosterRecord } from "../auth"
import { founderEmails } from "../founder-guard"

export const SKILL_PERMISSION_PREFIX = "skill:"
/**
 * The roster entry that lets someone other than the founder use the deal tools (TSK-180; founder, 2026-12-27: his
 * assistant now, and later "sales people, or a person who is creating deal flow"). It is an entry of its own: no skill,
 * no role and no owner address brings it, and it opens no skill. It says who may use the tools; whose deals they then
 * see is lib/deal-owners.ts. The founder needs none.
 */
export const DEAL_PERMISSION = "connector:deals"
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** The permission string for one skill. Refuses a name that is not a catalog-style skill name. */
export function skillPermission(skill: string): string {
  if (!SKILL_NAME.test(skill)) throw new Error(`not a skill name: ${skill}`)
  return `${SKILL_PERMISSION_PREFIX}${skill}`
}

/**
 * The catalog skills one person may run through the connector. `record` is their roster record (null when there is
 * none); `owner` says whether the address is a project owner (lib/auth.ts isOwnerEmail). Sorted, no duplicates.
 */
export function permittedSkills(record: RosterRecord | null, catalog: readonly string[], owner = false): string[] {
  const known = [...new Set(catalog.filter((s) => SKILL_NAME.test(s)))].sort()
  if (owner) return known
  if (!record || record.isActive === false) return []
  if (!Array.isArray(record.permissions)) return []
  const granted = new Set(
    record.permissions
      .filter((p): p is string => typeof p === "string" && p.startsWith(SKILL_PERMISSION_PREFIX))
      .map((p) => p.slice(SKILL_PERMISSION_PREFIX.length)),
  )
  return known.filter((s) => granted.has(s))
}

/** Whether a roster record holds DEAL_PERMISSION. A record that is missing or deactivated holds nothing. */
export function mayUseDealTools(record: RosterRecord | null): boolean {
  return !!record && record.isActive !== false && Array.isArray(record.permissions) && record.permissions.includes(DEAL_PERMISSION)
}

/** Whether an address is the owner, who holds every catalog skill without a grant. */
export function isConnectorOwner(email: string, env: Record<string, string | undefined> = process.env): boolean {
  const e = email.trim().toLowerCase()
  return !!e && (isOwnerEmail(e, env) || founderEmails(env).includes(e))
}

/** One roster read by address, with the record's id. A failed or empty lookup returns null, which grants nothing. */
export async function readRosterEntry(email: string): Promise<{ id: string; record: RosterRecord } | null> {
  try {
    const { getDb } = await import("../firebase-admin")
    const snap = await getDb().collection("crm_team_members").where("email", "==", email.toLowerCase()).limit(2).get()
    // Two records for one address is the sign-in gate's `duplicate_roster_records`: grant nothing.
    return snap.size === 1 ? { id: snap.docs[0].id, record: snap.docs[0].data() as RosterRecord } : null
  } catch (error) {
    console.error("[connector-434] roster lookup failed; no skills granted:", error)
    return null
  }
}

/** The roster record alone (readRosterEntry). */
export async function readRosterRecord(email: string): Promise<RosterRecord | null> {
  return (await readRosterEntry(email))?.record ?? null
}

/**
 * The reads `next_owner` is checked against (lib/next-owner.ts): the catalog's active skills, the active roster of
 * `crm_team_members` (the roster the connector's permissions read), and the linked Person's visibility. Shared by the
 * connector's task tools and the admin task route, so both apply the same rules.
 */
import { getDb } from "./firebase-admin"
import { readCatalog } from "./connector-434/dispatch"
import { getPerson } from "./firestore-people"
import { canSee, effectiveVisibility, type VisibilityViewer } from "./core-model/visibility"
import { isInLookup } from "./core-model/lookup-mark"
import { agentIdsFrom, checkNextOwnerInput, NextOwnerRefused, stampNextOwner, type NextOwner, type NextOwnerRules } from "./next-owner"

/** The roster's collection, named once for these checks. */
export const ROSTER_COLLECTION = "crm_team_members"

/** Names of the roster's active members. A failed read throws: a name cannot be cleared against a roster nobody read. */
export async function readActiveRosterNames(): Promise<string[]> {
  const snap = await getDb().collection(ROSTER_COLLECTION).get()
  return snap.docs
    .map((d) => d.data() as { name?: unknown; isActive?: unknown })
    .filter((r) => r.isActive !== false && typeof r.name === "string" && r.name.trim())
    .map((r) => (r.name as string).trim())
}

/** The rules for this check: agent ids from the catalog (unreadable: the reserved ids only) and the roster's names. */
export async function readNextOwnerRules(): Promise<NextOwnerRules> {
  const [catalog, rosterNames] = await Promise.all([readCatalog(), readActiveRosterNames()])
  return { agentIds: agentIdsFrom(catalog), rosterNames }
}

/**
 * Whether the linked Person must be hidden from other viewers, after checking the setter may see it. Any Person not
 * visible to every staff member (restricted or private) counts: a task can be read by people who may not open that
 * record, so only the founder is shown who it is. That over-hides a restricted Person from full admins, which fails
 * safe. A Person that does not exist and one the setter may not see get the same refusal, so the refusal says nothing
 * about a hidden record.
 */
export async function linkedPersonPrivate(personId: string, viewer: VisibilityViewer): Promise<boolean> {
  const person = await getPerson(personId).catch(() => null)
  if (!person || !canSee(person, viewer)) throw new NextOwnerRefused("next_owner.person_id names no People record you can see")
  // A person in the Lookup (TSK-117) is out of the CRM: no task hands work to them until someone restores them.
  if (isInLookup(person)) throw new NextOwnerRefused("next_owner.person_id names a person in the Removed list; restore them first")
  return effectiveVisibility(person) !== "business"
}

export interface ResolveNextOwnerInput {
  /** The ledger's actor form of whoever is setting it. */
  actor: string
  at: string
  viewer: VisibilityViewer
  assistant?: string
  client?: string
  /** Read once by a caller that checks several values; read here when absent. */
  rules?: NextOwnerRules
}

/**
 * A caller's `next_owner`, checked and stamped: the value to store, or null when the owner acts next (remove the
 * field). Throws NextOwnerRefused for anything the rules refuse.
 */
export async function resolveNextOwner(raw: unknown, i: ResolveNextOwnerInput): Promise<NextOwner | null> {
  const input = checkNextOwnerInput(raw, i.rules ?? (await readNextOwnerRules()))
  if (!input) return null
  const personPrivate = input.person_id ? await linkedPersonPrivate(input.person_id, i.viewer) : false
  return stampNextOwner(input, { actor: i.actor, at: i.at, assistant: i.assistant, client: i.client, personPrivate })
}

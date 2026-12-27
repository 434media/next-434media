/**
 * Who acts next on a task: `next_owner` on `crm_tasks` (To do hand-off fix; the founder's "Approve", 2026-12-14,
 * on the scope page "To do hand-off fix"; Core Data Model Spec, Task).
 *
 * `assigned_to` still decides whose list a row is on and is never repurposed. `next_owner` says who moves it next:
 *   owner   the row's owner (stored as no field at all, so every row written before this is right as it is)
 *   agent   an assistant, by its skill id (`chief-of-staff`, `build-coordinator`), never a persona name. Master 7.6:
 *           "What is authorized is the role, not the vendor." "Polí" and "Coordinator" are display labels only.
 *   person  someone outside 434, by name, with an optional link to their `crm_people` record. Never a teammate:
 *           naming one would work as a hand-off without the founder's yes.
 *
 * Who set it is stamped by the server, never taken from a caller: `set_by` in the ledger's actor form (`founder`,
 * `member:<roster id>`), and beside it the skill the call claimed (`assistant`) and the client the token proves
 * (`client`: `claude`, `chatgpt`, `slack`, or `admin` for the task drawer).
 *
 * Pure: the catalog's skill ids, the roster's names and the Person lookup are passed in.
 */
import { isLedgerActor } from "./agent/ledger"

export const NEXT_OWNER_KINDS = ["owner", "agent", "person"] as const
export type NextOwnerKind = (typeof NEXT_OWNER_KINDS)[number]

/**
 * Agent ids accepted beside the catalog's active skills. The build coordinator has no catalog entry yet: an entry
 * means an adapter and an SOP under the Skill Building Standard, a build of its own. When it joins the catalog under
 * this id, the id leaves this list and nothing stored changes.
 */
export const RESERVED_AGENT_IDS: readonly string[] = ["build-coordinator"]

/** Display labels, keyed by skill id. Anything not here shows its id. */
export const AGENT_LABELS: Readonly<Record<string, string>> = { "chief-of-staff": "Polí", "build-coordinator": "Coordinator" }

/** What an assistant may say it is on a write: attribution, not a permission (both reach the connector as the founder). */
export const ASSISTANT_IDS = ["chief-of-staff", "build-coordinator", "other"] as const
export type AssistantId = (typeof ASSISTANT_IDS)[number]

/** Clients a stamp may name. `admin` is the task drawer. */
export const NEXT_OWNER_CLIENTS = ["claude", "chatgpt", "slack", "admin"] as const

/** Shown for a linked Person the viewer may not see, when no name may be shown either. */
export const HIDDEN_PERSON_LABEL = "Someone outside 434"

export const SKILL_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/
const PERSON_ID = /^[A-Za-z0-9_-]{1,128}$/
const LINKISH = /(https?:|www\.|:\/\/|\.[a-z]{2,}\/)/i

/** What a caller may send. `kind: "owner"` alone; `agent` with `agent`; `person` with `name` and maybe `person_id`. */
export interface NextOwnerInput {
  kind: NextOwnerKind
  agent?: string
  name?: string
  person_id?: string
}

/** What is stored. `kind` is never `owner` here: the owner is stored as no field. */
export interface NextOwner {
  kind: Exclude<NextOwnerKind, "owner">
  agent?: string
  name?: string
  person_id?: string
  /** True when the linked Person was not visible to every staff member when it was set: only the founder sees who it is. */
  person_private?: boolean
  set_by: string
  set_at: string
  assistant?: string
  client?: string
}

export class NextOwnerRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "NextOwnerRefused"
  }
}

/** Case and spacing ignored, for matching a name against the roster. */
export const nameKey = (s: string): string => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()

/** The agent ids a next owner may name: the catalog's active skills, plus the reserved ids. */
export function agentIdsFrom(catalog: ReadonlyArray<{ name: string; status: string | null }>): string[] {
  return [...new Set([...catalog.filter((s) => s.status === "active" && SKILL_ID.test(s.name)).map((s) => s.name), ...RESERVED_AGENT_IDS])].sort()
}

export interface NextOwnerRules {
  /** From `agentIdsFrom`. Empty (an unreadable catalog) still admits the reserved ids. */
  agentIds: readonly string[]
  /** Names of the active members of `crm_team_members`. */
  rosterNames: readonly string[]
}

/**
 * The caller's value, checked. Returns null for `kind: "owner"` (remove the field). Throws NextOwnerRefused with a
 * sentence the caller can act on. Any key but the four is refused, so a caller can never send a stamp.
 */
export function checkNextOwnerInput(raw: unknown, rules: NextOwnerRules): NextOwnerInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new NextOwnerRefused("next_owner must be an object with a kind")
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (!["kind", "agent", "name", "person_id"].includes(k)) throw new NextOwnerRefused(`next_owner.${k} is not accepted; the server sets who set it`)
  }
  const kind = o.kind
  if (kind === "owner") {
    if (o.agent !== undefined || o.name !== undefined || o.person_id !== undefined) throw new NextOwnerRefused("next_owner of kind owner takes no other field")
    return null
  }
  if (kind === "agent") {
    if (o.name !== undefined || o.person_id !== undefined) throw new NextOwnerRefused("next_owner of kind agent takes only agent")
    const agent = typeof o.agent === "string" ? o.agent.trim() : ""
    const allowed = new Set([...rules.agentIds, ...RESERVED_AGENT_IDS])
    if (!SKILL_ID.test(agent) || !allowed.has(agent)) {
      throw new NextOwnerRefused(`next_owner.agent must be a skill id: ${[...allowed].sort().join(", ")}`)
    }
    return { kind, agent }
  }
  if (kind === "person") {
    if (o.agent !== undefined) throw new NextOwnerRefused("next_owner of kind person takes name and person_id, not agent")
    const name = typeof o.name === "string" ? o.name.normalize("NFKC").trim().replace(/[ \t]+/g, " ") : ""
    if (name.length < 2 || name.length > 80) throw new NextOwnerRefused("next_owner.name must be 2 to 80 characters")
    if (/[\r\n]/.test(name)) throw new NextOwnerRefused("next_owner.name must be one line")
    if (name.includes("@")) throw new NextOwnerRefused("next_owner.name is a name, not an address")
    if (LINKISH.test(name)) throw new NextOwnerRefused("next_owner.name must not carry a link")
    if (rules.rosterNames.some((r) => nameKey(r) === nameKey(name))) {
      throw new NextOwnerRefused("next_owner.name names a teammate; handing a row to a teammate is the founder's call")
    }
    let person_id: string | undefined
    if (o.person_id !== undefined && o.person_id !== "") {
      if (typeof o.person_id !== "string" || !PERSON_ID.test(o.person_id)) throw new NextOwnerRefused("next_owner.person_id must be a People record id")
      person_id = o.person_id
    }
    return { kind, name, ...(person_id ? { person_id } : {}) }
  }
  throw new NextOwnerRefused("next_owner.kind must be owner, agent or person")
}

export interface NextOwnerStamp {
  /** The ledger's actor form: `founder` or `member:<roster id>`. */
  actor: string
  at: string
  assistant?: string
  client?: string
  /** For a person with a `person_id`: whether the Person is private (the caller checked it can see it). */
  personPrivate?: boolean
}

/** The stored value: the checked input and the server's stamp. */
export function stampNextOwner(input: NextOwnerInput, stamp: NextOwnerStamp): NextOwner {
  if (input.kind === "owner") throw new NextOwnerRefused("the owner is stored as no next_owner")
  if (!isLedgerActor(stamp.actor) || stamp.actor === "system") throw new NextOwnerRefused("set_by must be founder or member:<id>")
  if (!stamp.at || Number.isNaN(Date.parse(stamp.at))) throw new NextOwnerRefused("set_at must be a time")
  if (stamp.assistant !== undefined && !(ASSISTANT_IDS as readonly string[]).includes(stamp.assistant)) throw new NextOwnerRefused("assistant must be a known id")
  if (stamp.client !== undefined && !(NEXT_OWNER_CLIENTS as readonly string[]).includes(stamp.client)) throw new NextOwnerRefused("client must be a known client")
  return {
    kind: input.kind,
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.name ? { name: input.name } : {}),
    ...(input.person_id ? { person_id: input.person_id } : {}),
    ...(input.person_id && stamp.personPrivate ? { person_private: true } : {}),
    set_by: stamp.actor,
    set_at: stamp.at,
    ...(stamp.assistant ? { assistant: stamp.assistant } : {}),
    ...(stamp.client ? { client: stamp.client } : {}),
  }
}

/** Two values are the same when who they name is: kind, agent, name and Person. Stamps are not compared. */
export function sameNextOwner(a: NextOwner | NextOwnerInput | null | undefined, b: NextOwner | NextOwnerInput | null | undefined): boolean {
  if (!a || !b) return !a && !b
  return a.kind === b.kind && (a.agent ?? "") === (b.agent ?? "") && (a.name ?? "") === (b.name ?? "") && (a.person_id ?? "") === (b.person_id ?? "")
}

/** A stored value read back, or undefined when absent or malformed (the owner acts). Never throws. */
export function normalizeNextOwner(raw: unknown): NextOwner | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined)
  const set_by = str(o.set_by), set_at = str(o.set_at)
  if (!set_by || !set_at) return undefined
  const base = { set_by, set_at, ...(str(o.assistant) ? { assistant: str(o.assistant) } : {}), ...(str(o.client) ? { client: str(o.client) } : {}) }
  if (o.kind === "agent" && str(o.agent)) return { kind: "agent", agent: str(o.agent), ...base }
  if (o.kind === "person" && str(o.name)) {
    return { kind: "person", name: str(o.name), ...(str(o.person_id) ? { person_id: str(o.person_id) } : {}), ...(o.person_private === true ? { person_private: true } : {}), ...base }
  }
  return undefined
}

/** An agent's label: "Polí", "Coordinator", or the id itself. */
export const agentLabel = (id: string): string => AGENT_LABELS[id] ?? id

/**
 * The words for who acts next, or null when the owner does (no pill). A linked private Person is named only to the
 * founder; anyone else sees "Someone outside 434".
 */
export function nextOwnerLabel(raw: unknown, viewer: { founder?: boolean } = {}): string | null {
  const n = normalizeNextOwner(raw)
  if (!n) return null
  if (n.kind === "agent") return n.agent ? agentLabel(n.agent) : null
  if (n.kind === "person") {
    if (n.person_private && viewer.founder !== true) return HIDDEN_PERSON_LABEL
    return n.name ?? HIDDEN_PERSON_LABEL
  }
  return null
}

/** A stored value as a viewer may see it: a private Person's name and id are removed for anyone but the founder. */
export function nextOwnerForViewer(raw: unknown, viewer: { founder?: boolean } = {}): NextOwner | undefined {
  // Read back first, so only the keys its kind carries ever leave the server, whatever is stored.
  const n = normalizeNextOwner(raw)
  if (!n) return undefined
  if (n.kind === "person" && n.person_private && viewer.founder !== true) {
    const { person_id: _p, ...rest } = n
    void _p
    return { ...rest, name: HIDDEN_PERSON_LABEL }
  }
  return n
}

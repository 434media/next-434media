import type { User } from "./session-cookie"
import { normalizeAssigneeName } from "../components/crm/types"
import { founderDecision, founderEmails } from "./founder-guard"
import { nameKey, SKILL_ID } from "./next-owner"

/**
 * Whose a deal is (TSK-179). A deal belongs to whoever created it and whoever it is assigned to, and the founder sees
 * every one (founder, 2026-12-27: a salesperson sees "only the deals they they have created or assigned to them and that
 * is what is assessed against" their goal). For everyone else, a super admin included, the deal is not there: left out of
 * lists, counts and totals, and "not found" by id. Writes follow reads, as with the founder's tasks (lib/founder-rows.ts).
 *
 * Both owners are stored as an owner key (ownerKey), which the store writes (lib/firestore-crm.ts) and no request can set:
 *  - `created_by`, stamped when the deal is created;
 *  - `assigned_to_key`, stamped beside `assigned_to` when a deal is created or its assignee changes. The name itself
 *    decides nothing: people edit their own, may share one, and any name can be typed. A deal whose assignee was set
 *    before this field existed has no key, and nothing is read from the name: the deals of the past are the founder's
 *    (2026-12-27: "all deals in the past belonged to me"), until he assigns one again.
 *
 * Today every key the store writes is a person's sign-in address. Later an agent may own a deal under a key of its own. An
 * assistant acting on a person's instruction (the 434 connector) is not the owner: that person is.
 *
 * `isTheirDeal` is the one answer to "is this deal theirs", kept apart from sessions and pages: a person's own goal will be
 * measured with it, beside "won this year" (lib/crm/brand-goals.ts). Server only.
 */

const text = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "")
const ADDRESS = /^[^\s@:]+@[^\s@:]+$/
const AGENT = "agent:"

/**
 * A person's key: their sign-in address, lower-cased. Anything else gives "", which owns nothing. That includes an agent's
 * key, and an address that begins like one ("agent:x@example.com"), so whoever signs in is only ever matched as a person.
 */
export function personKey(address: unknown): string {
  const key = text(address)
  return ADDRESS.test(key) ? key : ""
}

/**
 * Whoever owns a deal, as it is stored: a person's sign-in address, or an agent as `agent:<skill id>`. An address has an
 * "@" and never a ":", an agent's key the reverse, so neither can be the other. Anything else, a display name included,
 * gives "" and owns nothing. No agent creates or is assigned a deal yet.
 */
export function ownerKey(stored: unknown): string {
  const key = text(stored)
  return personKey(key) || (key.startsWith(AGENT) && SKILL_ID.test(key.slice(AGENT.length)) ? key : "")
}

const field = (deal: object | null | undefined, name: string): unknown => (deal as Record<string, unknown> | null | undefined)?.[name]

/** Whether the person who signs in with this address created this deal. */
export function isDealCreator(address: string | null | undefined, deal: object | null | undefined): boolean {
  const who = personKey(address)
  return who !== "" && ownerKey(field(deal, "created_by")) === who
}

/** Whether this deal is theirs: they created it, or it is assigned to them. */
export function isTheirDeal(address: string | null | undefined, deal: object | null | undefined): boolean {
  const who = personKey(address)
  return isDealCreator(address, deal) || (who !== "" && ownerKey(field(deal, "assigned_to_key")) === who)
}

/** Who is asking. An empty address owns nothing. */
export interface DealViewer {
  founder: boolean
  address: string
}

/**
 * A caller known by address, and by whether the founder guard passed them. An address of the founder's that did not pass
 * it (an unverified sign-in) must not get past it by owning his deals, so it is dropped. With no founder configured his
 * address cannot be told apart, so every address is.
 */
export function dealViewerAt(address: string | null | undefined, founder: boolean): DealViewer {
  const who = personKey(address)
  const founders = founderEmails()
  return { founder, address: founder || (founders.length > 0 && !founders.includes(who)) ? who : "" }
}

/** The person signed in. */
export function dealViewerOf(session: User | null): DealViewer {
  return dealViewerAt(session?.email, founderDecision(session, founderEmails()).allowed)
}

/** Whoever reads the mail sent to this address: the founder at one of his own, or one person. */
export function dealReaderAt(address: string | null | undefined): DealViewer {
  return dealViewerAt(address, founderEmails().includes(personKey(address)))
}

/** Whether this person may see a deal, and so change it. False reads as "not found" everywhere. */
export function maySeeDeal(viewer: DealViewer, deal: object | null | undefined): boolean {
  return Boolean(deal) && (viewer.founder || isTheirDeal(viewer.address, deal))
}

/** Whether this person decides whose a record is: hands a deal on, deletes it, makes an account a deal or a deal an account. */
export function mayGiveDeal(viewer: DealViewer, record: object | null | undefined): boolean {
  return Boolean(record) && (viewer.founder || isDealCreator(viewer.address, record))
}

// ── The two owners, as the store writes them ──────────────────────────────────────────────────────────────────────

/** The `created_by` a create stamps: the sign-in address of whoever created it, or nothing when there is none. */
export function dealCreatorStamp(address: string | null | undefined): { created_by?: string } {
  const by = personKey(address)
  return by ? { created_by: by } : {}
}

const STORE_OWNED: ReadonlySet<string> = new Set(["created_by", "assigned_to_key"])
/** Fields a save may set whole, never through a path: "assigned_to.x" would change the name without the store seeing it. */
const WHOLE_ONLY: ReadonlySet<string> = new Set(["assigned_to", "is_opportunity"])

/**
 * A write without the two owners' keys: the store's stamps are the only thing that sets them, for everyone, the founder
 * included. A dotted name ("created_by.x") is a path into the same field in Firestore, so it is left out too.
 */
export function withoutDealOwners<T extends object>(data: T): T {
  return Object.fromEntries(
    Object.entries(data).filter(([key]) => {
      const [name, ...path] = key.split(".")
      return !STORE_OWNED.has(name) && !(path.length > 0 && WHOLE_ONLY.has(name))
    }),
  ) as T
}

const NOBODY = nameKey(normalizeAssigneeName(""))

/** An assignee's name as two are compared, ignoring case and spacing, after the app's short names. "" is nobody. */
export function assigneeKey(name: unknown): string {
  const key = typeof name === "string" ? nameKey(normalizeAssigneeName(name)) : ""
  return key === NOBODY ? "" : key
}

/** A roster record (`crm_team_members`), as far as an assignee is looked up in it. */
export interface RosterName {
  name?: unknown
  email?: unknown
  isActive?: unknown
}

/**
 * The address an assignee's name stands for: that of the one active roster record with that name. Nobody by that name,
 * two people by it, or an address two records share gives none, and the deal is then shown to nobody new.
 */
export function assigneeAddress(name: unknown, roster: readonly RosterName[]): string | null {
  const key = assigneeKey(name)
  if (!key) return null
  const named = roster.filter((r) => r.isActive !== false && assigneeKey(r.name) === key)
  const address = named.length === 1 ? personKey(named[0].email) : ""
  return address && roster.filter((r) => personKey(r.email) === address).length === 1 ? address : null
}

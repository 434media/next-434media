import type { User } from "./session-cookie"
import { founderDecision, founderEmails } from "./founder-guard"

/**
 * Who may see what a deal is worth (TSK-179). The founder sees every deal's pitch value, monthly retainer and lifetime
 * value. Whoever created a deal sees that deal's, and may change them (founder, 2026-12-27: "Similar to tasks, if someone
 * creates the item, they should have full view and ownership of the item they created."). Nobody else sees any, a super
 * admin included, and a total for anyone but the founder is made from their own deals alone. This is the one place that
 * decides it, record by record, beside the founder guard and on the same decision (founderDecision), so it fails closed.
 *
 * The creator is `created_by`: the sign-in address the store stamps when a deal is created (lib/firestore-crm.ts), which
 * no request can set or change. Never a display name, which people edit and may share, and never `assigned_to`, which any
 * CRM user may edit. A deal with no creator on record is the founder's alone.
 *
 * Server only, and before the answer leaves: hiding an amount on a page is not enough. A hidden amount is left out of
 * the answer, never sent as 0 or null, so a page can tell "hidden" from "zero". Every function here answers with a copy.
 * The CRM reads share a 30-second cache (lib/firestore-crm.ts), and changing a cached record would take the amount from
 * the founder too, or blank it on the next save.
 *
 * A new route, email, stored record or connector tool that answers with a deal passes it through here. Progress towards
 * a brand's yearly goal, for the people allowed to make deals, is lib/deal-goals.ts.
 */

/** A deal's amounts, by the names the app uses. */
export const DEAL_AMOUNT_FIELDS = ["pitch_value", "monthly_retainer", "lifetime_value"] as const

/** Every name an amount is stored under: the three above and the older ones normalizeClientData still reads. */
const STORED_AMOUNT_NAMES: ReadonlySet<string> = new Set([
  ...DEAL_AMOUNT_FIELDS,
  "deal_value",
  "retainer",
  "Monthly Retainer",
  "ltv",
  "Lifetime Value",
])

/** The names an amount has on an answer: the stored ones, and `value`, an Opportunity's. */
const ANSWERED_AMOUNT_NAMES: ReadonlySet<string> = new Set([...STORED_AMOUNT_NAMES, "value"])

/** Google Analytics holds a won deal's amount as this event's value (lib/ga4-events.ts trackOpportunityWon). */
const WON_EVENT = "opportunity_won"

const addressKey = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "")

/** The `created_by` a create stamps: the creator's sign-in address, or nothing when there is none. */
export function dealCreatorStamp(address: string | null | undefined): { created_by?: string } {
  const by = addressKey(address)
  return by ? { created_by: by } : {}
}

/**
 * A write to the store without `created_by`: the create's stamp is the only thing that sets it, for everyone, the founder
 * included. A dotted name ("created_by.x") is a path into the same field in Firestore, so it is left out too.
 */
export function withoutCreator<T extends object>(data: T): T {
  return Object.fromEntries(Object.entries(data).filter(([key]) => key.split(".")[0] !== "created_by")) as T
}

/**
 * Whether this person created this deal: its `created_by` is their sign-in address. As with tasks (isRowCreator in
 * lib/founder-rows.ts), a deal the founder created is never matched here. He passes the founder guard, which also
 * requires a verified address, and an unverified session under his address must not get past it this way. With no
 * founder configured his deals cannot be told apart, so nobody is matched.
 */
export function isDealCreator(session: User | null, deal: object | null): boolean {
  const by = addressKey((deal as { created_by?: unknown } | null)?.created_by)
  const founders = founderEmails()
  if (!by || founders.length === 0 || founders.includes(by)) return false
  return by === addressKey(session?.email)
}

/** Whether this person sees every deal's amounts, and so totals over all of them: the founder only. */
export function seesEveryAmount(session: User | null): boolean {
  return founderDecision(session, founderEmails()).allowed
}

/** Whether this person sees, and may change, this deal's amounts: the founder, or whoever created it. */
export function canSeeDealAmounts(session: User | null, deal: object | null): boolean {
  return seesEveryAmount(session) || isDealCreator(session, deal)
}

/** Whose deals a total in this person's answer is made from, so a page can label it: every deal, or their own. */
export type AmountsScope = "all" | "own"
export const amountsScope = (session: User | null): AmountsScope => (seesEveryAmount(session) ? "all" : "own")

function without<T extends object>(record: T, names: ReadonlySet<string>): T {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !names.has(key))) as T
}

/** One deal, client or opportunity, as this person may see it. Always a copy. */
export function dealForViewer<T extends object>(deal: T, session: User | null): T {
  return canSeeDealAmounts(session, deal) ? { ...deal } : without(deal, ANSWERED_AMOUNT_NAMES)
}

/** A list of deals as this person may see it. The order is the caller's: never one made from an amount. */
export function dealsForViewer<T extends object>(deals: readonly T[], session: User | null): T[] {
  return deals.map((deal) => dealForViewer(deal, session))
}

/**
 * The sum of an amount over many deals: over all of them for the founder, over the ones they created for anyone else.
 * Undefined, and so left out of the answer, when none of the deals is theirs.
 */
export function totalForViewer<T extends object>(deals: readonly T[], session: User | null, amount: (deal: T) => number | undefined): number | undefined {
  const all = seesEveryAmount(session)
  const counted = all ? deals : deals.filter((deal) => isDealCreator(session, deal))
  return all || counted.length > 0 ? counted.reduce((sum, deal) => sum + (amount(deal) || 0), 0) : undefined
}

/** Pipeline columns: each column's total, made from the deals in it as totalForViewer does, and each of those deals. */
export function pipelineForViewer<D extends { value?: number }, C extends { opportunities: D[]; totalValue?: number }>(columns: readonly C[], session: User | null): C[] {
  return columns.map((column) => ({
    ...column,
    totalValue: totalForViewer(column.opportunities, session, (deal) => deal.value),
    opportunities: dealsForViewer(column.opportunities, session),
  }))
}

/**
 * A save from this person, with the amounts left out when they cannot see them. Their form never received the amount,
 * so whatever it sends back (0, an old value, nothing) is not an edit: the stored amount stays, and the rest of the
 * deal saves. A dotted name ("pitch_value.x") is a path into the same field in Firestore, so it is left out too.
 */
export function dealUpdatesFrom<T extends object>(updates: T, session: User | null, before: object | null): T {
  if (canSeeDealAmounts(session, before)) return { ...updates }
  return Object.fromEntries(Object.entries(updates).filter(([key]) => !STORED_AMOUNT_NAMES.has(key.split(".")[0]))) as T
}

/**
 * A Google Analytics events or conversions answer. The won event's value is the sum of every won deal's amount, so it
 * is left out for anyone but the founder, with the total that contains it. Every other event keeps its value.
 */
export function analyticsEventsForViewer<R extends { eventName: string }, A extends { data: R[] }>(answer: A, session: User | null): A {
  if (seesEveryAmount(session) || !answer.data.some((row) => row.eventName === WON_EVENT)) return answer
  return {
    ...without(answer, new Set(["totalRevenue"])),
    data: answer.data.map((row) => (row.eventName === WON_EVENT ? without(row, new Set(["eventValue", "totalRevenue"])) : row)),
  }
}

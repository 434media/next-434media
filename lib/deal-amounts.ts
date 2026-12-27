import type { User } from "./session-cookie"
import { founderDecision, founderEmails } from "./founder-guard"

/**
 * Who may see what a deal is worth (TSK-179; founder, 2026-12-27: "hide first"). A deal's pitch value, monthly retainer
 * and lifetime value, and every total, average or ranking made from them, reach the founder only. This is the one place
 * that decides it, beside the founder guard and on the same decision (founderDecision), so it fails closed: no session,
 * no founder address configured, an unverified email or anyone else, a super admin included, sees no amount.
 *
 * Server only, and before the answer leaves: hiding an amount on a page is not enough. A hidden amount is left out of
 * the answer, never sent as 0 or null, so a page can tell "hidden" from "zero". Every function here answers with a copy.
 * The CRM reads share a 30-second cache (lib/firestore-crm.ts), and changing a cached record would take the amount from
 * the founder too, or blank it on the next save.
 *
 * A new route, email, stored record or connector tool that answers with a deal passes it through here.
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

/** The names an amount or a total of amounts has on an answer: the stored ones, and the mapped ones below. */
const ANSWERED_AMOUNT_NAMES: ReadonlySet<string> = new Set([
  ...STORED_AMOUNT_NAMES,
  "value", // Opportunity
  "totalValue", // a pipeline column
  "pipelineValue", // the dashboard's stats and the client 360's summary
  "closedWonValue",
  "wonValue",
])

/** Google Analytics holds a won deal's amount as this event's value (lib/ga4-events.ts trackOpportunityWon). */
const WON_EVENT = "opportunity_won"

/**
 * Whether this person sees this deal's amounts. `deal` is the record, or null for a figure made from many deals.
 * Today only the founder does, whatever the record. "A salesperson sees the amounts on their own deals" is one more
 * line here, on `deal`; it is not decided, so it is not written.
 */
export function canSeeDealAmounts(session: User | null, deal: object | null): boolean {
  void deal
  return founderDecision(session, founderEmails()).allowed
}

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

/** Totals over many deals (`pipelineValue`, `totalValue`, ...) beside other figures: the amounts left out, the rest kept. */
export function totalsForViewer<T extends object>(totals: T, session: User | null): T {
  return canSeeDealAmounts(session, null) ? { ...totals } : without(totals, ANSWERED_AMOUNT_NAMES)
}

/** Pipeline columns: each column's total, and each deal in it. */
export function pipelineForViewer<D extends object, C extends { opportunities: D[] }>(columns: readonly C[], session: User | null): C[] {
  return columns.map((column) => ({ ...totalsForViewer(column, session), opportunities: dealsForViewer(column.opportunities, session) }))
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
 * A Google Analytics events or conversions answer. The won event's value is the sum of the won deals' amounts, so it is
 * left out for anyone who may not see them, with the total that contains it. Every other event keeps its value.
 */
export function analyticsEventsForViewer<R extends { eventName: string }, A extends { data: R[] }>(answer: A, session: User | null): A {
  if (canSeeDealAmounts(session, null) || !answer.data.some((row) => row.eventName === WON_EVENT)) return answer
  return {
    ...without(answer, new Set(["totalRevenue"])),
    data: answer.data.map((row) => (row.eventName === WON_EVENT ? without(row, new Set(["eventValue", "totalRevenue"])) : row)),
  }
}

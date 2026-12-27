import { assigneeKey, mayGiveDeal, maySeeDeal, type DealViewer } from "./deal-owners"

/**
 * What an answer about deals and accounts may hold, and what a save may change (TSK-179). Whose a deal is, is
 * lib/deal-owners.ts; this is what follows from it:
 *  - a deal reaches the founder, its creator and the person it is assigned to, whole, its amounts included. For anyone
 *    else it is left out, so every count and total made from what is left covers the reader's own deals alone;
 *  - a plain client account reaches every CRM user, as before. Its monthly retainer and lifetime value reach the founder
 *    and whoever created the account; for anyone else they are left out, never sent as 0 or null, so a page can tell
 *    "hidden" from "zero".
 *
 * Server only, and before the answer leaves: hiding something on a page is not enough. Every function here answers with a
 * copy. The CRM reads share a 30-second cache (lib/firestore-crm.ts), and changing a cached record would take the amount
 * from the founder too, or blank it on the next save.
 *
 * A new route, email or connector tool that reads deals passes them through here, or through maySeeDeal.
 */

/** Every name an amount is stored under: the app's three and the older ones normalizeClientData still reads. */
const AMOUNT_NAMES: ReadonlySet<string> = new Set([
  "pitch_value",
  "monthly_retainer",
  "lifetime_value",
  "deal_value",
  "retainer",
  "Monthly Retainer",
  "ltv",
  "Lifetime Value",
])

/** Google Analytics counts a won deal as this event, with its amount as the value (lib/ga4-events.ts trackOpportunityWon). */
const WON_EVENT = "opportunity_won"

/** A save or a record without its amounts. A dotted name ("pitch_value.x") is a path into the same field in Firestore. */
function withoutAmounts<T extends object>(record: T): T {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !AMOUNT_NAMES.has(key.split(".")[0]))) as T
}

const isDeal = (record: object): boolean => Boolean((record as { is_opportunity?: unknown }).is_opportunity)

/** Whose deals this person's answer holds, so a page can label a total: "all" of them, or their "own". */
export type AmountsScope = "all" | "own"
export const amountsScope = (viewer: DealViewer): AmountsScope => (viewer.founder ? "all" : "own")

/** One `crm_clients` record as this person may see it, or null when it is a deal that is not theirs. */
export function clientForViewer<T extends object>(client: T, viewer: DealViewer): T | null {
  if (isDeal(client)) return maySeeDeal(viewer, client) ? { ...client } : null
  return mayGiveDeal(viewer, client) ? { ...client } : withoutAmounts(client)
}

/** A list of `crm_clients` records, deals and accounts, as this person may see it. */
export function clientsForViewer<T extends object>(clients: readonly T[], viewer: DealViewer): T[] {
  return clients.map((client) => clientForViewer(client, viewer)).filter((client): client is T => client !== null)
}

/** The deals in a list of Opportunities that are this person's. */
export function dealsForViewer<T extends object>(deals: readonly T[], viewer: DealViewer): T[] {
  return deals.filter((deal) => maySeeDeal(viewer, deal)).map((deal) => ({ ...deal }))
}

/** Pipeline columns with this person's deals alone, and each column's total made from those. */
export function pipelineForViewer<D extends { value?: number }, C extends { opportunities: D[]; totalValue: number }>(columns: readonly C[], viewer: DealViewer): C[] {
  return columns.map((column) => {
    const opportunities = dealsForViewer(column.opportunities, viewer)
    return { ...column, opportunities, totalValue: opportunities.reduce((sum, deal) => sum + (deal.value || 0), 0) }
  })
}

/** A save this person may make, with what they may not change left out, or the refusal to answer with. */
export type ClientSave<T> = { updates: T } | { error: string; status: 403 | 404 }

/**
 * What a save of a deal or an account may change.
 *  - A deal that is not theirs is not found, as if it did not exist.
 *  - Its creator and the person it is assigned to change the deal, its amounts and its stage. Only the founder and the
 *    creator change who it is assigned to.
 *  - Only the founder and the record's creator make an account a deal or a deal an account: it decides who sees the
 *    record. Otherwise anyone could hide an account from everyone else, or open its amounts by making it their deal.
 *  - An account's amounts are left out of anyone else's save. Their form never received them, so whatever it sends back is
 *    not an edit, and the rest of the account saves.
 * The page sends the whole form, so a field sent unchanged is no attempt to change it: it is left out, not refused.
 */
export function clientSaveFor<T extends object>(sent: T, viewer: DealViewer, before: object | null): ClientSave<T> {
  if (!before || (isDeal(before) && !maySeeDeal(viewer, before))) return { error: "Client not found", status: 404 }
  const gives = mayGiveDeal(viewer, before)
  const { is_opportunity, assigned_to, ...rest } = sent as { is_opportunity?: unknown; assigned_to?: unknown }
  const updates: Record<string, unknown> = { ...rest }

  if (is_opportunity !== undefined && Boolean(is_opportunity) !== isDeal(before)) {
    if (!gives) return { error: "Only the founder, or whoever created this record, can turn an account into a deal or a deal into an account.", status: 403 }
    updates.is_opportunity = is_opportunity
  }
  if (assigned_to !== undefined) {
    const changed = assigneeKey(assigned_to) !== assigneeKey((before as { assigned_to?: unknown }).assigned_to)
    if (changed && isDeal(before) && !gives) return { error: "Only the founder, or whoever created this deal, can change who it is assigned to.", status: 403 }
    if (changed || !isDeal(before)) updates.assigned_to = assigned_to
  }
  return { updates: (isDeal(before) || gives ? updates : withoutAmounts(updates)) as T }
}

/**
 * A Google Analytics events or conversions answer. The won event counts the won deals and adds up what they are worth, so
 * for anyone but the founder it is left out, and taken off the totals that contain it. Every other event is as it was.
 */
export function analyticsEventsForViewer<
  R extends { eventName: string; eventCount?: number; conversions?: number; totalRevenue?: number },
  A extends { data: R[]; totalEvents?: number; totalConversions: number; totalRevenue?: number },
>(answer: A, viewer: DealViewer): A {
  if (viewer.founder) return answer
  const won = answer.data.filter((row) => row.eventName === WON_EVENT)
  if (won.length === 0) return answer
  const off = (count: (row: R) => number | undefined) => won.reduce((sum, row) => sum + (count(row) ?? 0), 0)
  return {
    ...answer,
    data: answer.data.filter((row) => row.eventName !== WON_EVENT),
    totalConversions: answer.totalConversions - off((row) => row.conversions),
    ...(answer.totalEvents === undefined ? {} : { totalEvents: answer.totalEvents - off((row) => row.eventCount) }),
    ...(answer.totalRevenue === undefined ? {} : { totalRevenue: answer.totalRevenue - off((row) => row.totalRevenue) }),
  }
}

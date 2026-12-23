/**
 * A lead's conversion to a client, once (M12, 2026-12-09 review).
 *
 * The guard and the writes are one transaction: the lead is read, a lead that already carries
 * `converted_to_client_id` is refused, and otherwise the client (with its OPP reference when it opens as an
 * opportunity), the counter and the lead's conversion link are written together. Two clicks, or two tabs, race on
 * the lead document; Firestore retries the loser, which then reads the link the winner wrote and creates nothing. So
 * a double-click can no longer make two clients or spend two OPP numbers, and a client can no longer be left without
 * its lead's back-link.
 *
 * Stored shapes are unchanged: the client is the record `createClient` writes, and the lead gets the same three
 * fields the route wrote before (`status`, `converted_to_client_id`, `converted_at`) plus `updated_at`.
 */
import { REF_COUNTER_COLLECTION, formatRef, nextNumberFrom, refCounterDocId, type RefStore } from "./record-refs"

export type ConvertOutcome =
  | { status: "not_found" }
  | { status: "already_converted"; clientId: string }
  | { status: "converted"; clientId: string; ref?: string }

export interface ConvertLeadInput {
  leadsCollection: string
  clientsCollection: string
  leadId: string
  /** The client record to write (without id). An opportunity gets an OPP reference in the same transaction. */
  client: Record<string, unknown> & { is_opportunity?: boolean }
  /** ISO time stamped as `converted_at` and the lead's `updated_at`. */
  convertedAt: string
  /** The counter's `updated_at` (a server timestamp in production). */
  now?: unknown
}

export async function convertLeadOnce(store: RefStore, input: ConvertLeadInput): Promise<ConvertOutcome> {
  const clientId = store.newId(input.clientsCollection)
  return store.transact(async (tx) => {
    // Every read before every write, as Firestore requires.
    const lead = await tx.get(input.leadsCollection, input.leadId)
    if (!lead) return { status: "not_found" } as const
    const existing = lead.converted_to_client_id
    if (typeof existing === "string" && existing) return { status: "already_converted", clientId: existing } as const

    let ref: string | undefined
    if (input.client.is_opportunity) {
      const n = nextNumberFrom("OPP", await tx.get(REF_COUNTER_COLLECTION, refCounterDocId("OPP")))
      ref = formatRef("OPP", n)
      tx.set(
        REF_COUNTER_COLLECTION,
        refCounterDocId("OPP"),
        { next: n + 1, ...(input.now !== undefined ? { updated_at: input.now } : {}) },
        { merge: true },
      )
    }
    tx.set(input.clientsCollection, clientId, { ...input.client, ...(ref ? { ref } : {}) })
    tx.set(
      input.leadsCollection,
      input.leadId,
      { status: "converted", converted_to_client_id: clientId, converted_at: input.convertedAt, updated_at: input.convertedAt },
      { merge: true },
    )
    return { status: "converted", clientId, ...(ref ? { ref } : {}) } as const
  })
}

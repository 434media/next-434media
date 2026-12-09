/**
 * The server half of lib/spend-caps.ts: this month's spend for a path, read fresh from the cost records, and the cap
 * check every paid path runs before its model call. The read is the one the Ask panel uses (lib/ask/server.ts
 * readAskMonthSpend): one range query on `at` from the month's first instant, summed by kind.
 */
import { capDecision, monthStartOf, monthlyCapUsd, spendOf, type CapDecision, type SpendCapId } from "./spend-caps"
import { reserveSpend, settleSpend, type HoldStore } from "./spend-holds"

/** The path's spend since the month began. Throws when the records cannot be read; callers fail closed. */
export async function readMonthSpend(id: SpendCapId, now = new Date().toISOString()): Promise<number> {
  const { readCallCostsSince } = await import("./engine/cost-ledger")
  const since = monthStartOf(now)
  return spendOf(await readCallCostsSince(since), id, since)
}

/** The month's figure for a meter: `spentUsd` is null when it could not be read. */
export async function monthStatus(id: SpendCapId, now = new Date().toISOString()): Promise<{ spentUsd: number | null; capUsd: number }> {
  const capUsd = monthlyCapUsd(id)
  try {
    return { spentUsd: await readMonthSpend(id, now), capUsd }
  } catch (e) {
    console.error(`[spend-caps] ${id}: this month's spend could not be read:`, e instanceof Error ? e.message : e)
    return { spentUsd: null, capUsd }
  }
}

/** The check before a paid call: refuses at or over the cap, and when the spend cannot be read. */
export async function checkMonthCap(id: SpendCapId, now = new Date().toISOString()): Promise<CapDecision> {
  const { spentUsd, capUsd } = await monthStatus(id, now)
  return capDecision(id, spentUsd, capUsd)
}

/** The hold documents (lib/spend-holds.ts): `spend_holds/<cap id>`, `{ holds: SpendHold[] }`. */
const SPEND_HOLDS_COLLECTION = "spend_holds"

export function firestoreHoldStore(): HoldStore {
  return {
    async transact(capId, fn) {
      const { getDb } = await import("./firebase-admin")
      const db = getDb()
      const ref = db.collection(SPEND_HOLDS_COLLECTION).doc(capId)
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const out = fn(snap.exists ? snap.get("holds") : [])
        if (out.holds) tx.set(ref, { holds: out.holds, updatedAt: new Date().toISOString() })
        return out.result
      })
    },
  }
}

/**
 * The check before a paid call whose cost is recorded later (review 2026-12-09, M10): the month's recorded spend plus
 * every live hold, checked and held in one transaction, so concurrent requests cannot all pass. Refuses at or over the
 * cap, and when the spend or the holds cannot be read. On `ok`, call settleMonthCap with the same holdId once the cost
 * is recorded or the call ends without one.
 */
export async function reserveMonthCap(id: SpendCapId, holdId: string, estimateUsd: number, now = new Date()): Promise<CapDecision> {
  const { spentUsd, capUsd } = await monthStatus(id, now.toISOString())
  try {
    return await reserveSpend(firestoreHoldStore(), id, spentUsd, { id: holdId, usd: estimateUsd, at: now.getTime() }, capUsd)
  } catch (e) {
    console.error(`[spend-caps] ${id}: the hold could not be taken:`, e instanceof Error ? e.message : e)
    return capDecision(id, null, capUsd)
  }
}

/** Removes a hold. Never throws: a hold left behind lapses after HOLD_STALE_MS. */
export async function settleMonthCap(id: SpendCapId, holdId: string): Promise<void> {
  try {
    await settleSpend(firestoreHoldStore(), id, holdId, Date.now())
  } catch (e) {
    console.error(`[spend-caps] ${id}: hold ${holdId} not settled; it lapses on its own:`, e instanceof Error ? e.message : e)
  }
}

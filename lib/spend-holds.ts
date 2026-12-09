/**
 * Holds on a monthly spend cap (review 2026-12-09, M10). Pure: the store is injected, so the test runs it in memory
 * (lib/__tests__/spend-holds.test.ts); lib/spend-caps-server.ts passes Firestore.
 *
 * The cap check alone (lib/spend-caps.ts capDecision) reads what the ledger has recorded. A video's cost is recorded
 * minutes after the check, so concurrent requests all read the same figure and all pass. A hold closes that gap: the
 * check and the hold are one transaction on the cap's hold document, so the second request sees the first's estimate.
 *
 *  - Reserve: refused when the recorded spend plus every live hold is at or over the cap (the cap's own rule, "over by
 *    one run" at most); otherwise the estimate is held. A spend that could not be read refuses (fails closed).
 *  - Settle: once the call's cost is recorded (or the call refused before any work), its hold is removed. Between the
 *    record and the settle the cost is counted twice, which errs high.
 *  - A hold older than HOLD_STALE_MS no longer counts, so a run that died without settling cannot lock the cap.
 */
import { capDecision, type CapDecision, type SpendCapId } from "./spend-caps"

export interface SpendHold {
  id: string
  usd: number
  /** Epoch ms when it was taken. */
  at: number
}

/** Longer than the longest paid call (generate-asset's maxDuration, 800 s), so a live run's hold never lapses. */
export const HOLD_STALE_MS = 20 * 60_000

export function liveHolds(holds: unknown, nowMs: number): SpendHold[] {
  if (!Array.isArray(holds)) return []
  return holds.filter(
    (h): h is SpendHold =>
      !!h && typeof h.id === "string" && typeof h.usd === "number" && Number.isFinite(h.usd) && h.usd >= 0 &&
      typeof h.at === "number" && nowMs - h.at < HOLD_STALE_MS,
  )
}

/** The cap decision counting the live holds, and the holds to store when it admits the call. */
export function reserveDecision(
  id: SpendCapId,
  spentUsd: number | null,
  holds: SpendHold[],
  hold: SpendHold,
  capUsd: number,
): { decision: CapDecision; holds: SpendHold[] } {
  const held = holds.reduce((n, h) => n + h.usd, 0)
  const decision = capDecision(id, spentUsd === null ? null : spentUsd + held, capUsd)
  return { decision, holds: decision.ok ? [...holds.filter((h) => h.id !== hold.id), hold] : holds }
}

/** One cap's hold document, read and written in a transaction. */
export interface HoldStore {
  transact<R>(capId: SpendCapId, fn: (holds: unknown) => { holds?: SpendHold[]; result: R }): Promise<R>
}

export async function reserveSpend(
  store: HoldStore,
  capId: SpendCapId,
  spentUsd: number | null,
  hold: SpendHold,
  capUsd: number,
): Promise<CapDecision> {
  return store.transact<CapDecision>(capId, (stored) => {
    const r = reserveDecision(capId, spentUsd, liveHolds(stored, hold.at), hold, capUsd)
    return r.decision.ok ? { holds: r.holds, result: r.decision } : { result: r.decision }
  })
}

/**
 * Whether a failed paid call may still have been billed, so its estimate is recorded (review 2026-12-09, M10: failed
 * paid jobs recorded nothing). A 4xx refusal (bad input, no credits, rate limit, unknown model) happened before any
 * work and is not recorded; a timeout, a 5xx, or a call that returned no media is.
 */
export function failureMayBeBilled(status: number | undefined): boolean {
  return status === undefined || status === 408 || status >= 500
}

export async function settleSpend(store: HoldStore, capId: SpendCapId, holdId: string, nowMs: number): Promise<void> {
  await store.transact(capId, (stored) => ({ holds: liveHolds(stored, nowMs).filter((h) => h.id !== holdId), result: undefined }))
}

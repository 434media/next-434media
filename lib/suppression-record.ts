/**
 * Which reason a suppressed address keeps. Pure; lib/firestore-suppression.ts writes the result.
 *
 * A bounce or a spam complaint (HARD_SUPPRESSIONS) can never be overridden by a rep, and an ordinary opt-out can. So
 * the hard one is kept beside the first reason, in `hard_reason`, whichever came first. The first reason stays as it
 * is: the daily job finds the unsubscribe clicks still to be written to Mailchimp by it.
 */
import { HARD_SUPPRESSIONS } from "./outbound-gates"

export interface StoredSuppression {
  reason?: unknown
  ts?: unknown
  hard_reason?: unknown
  hard_at?: unknown
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "")

/** The reason a send decision goes by. No stored reason reads as "unknown", so the address still counts as suppressed. */
export function strongestReason(stored: StoredSuppression): string {
  return text(stored.hard_reason) || text(stored.reason) || "unknown"
}

/**
 * The fields to write when `reason` arrives for an address, or null when the record already says it. `replace` is for
 * the unsubscribe link, whose click always becomes the reason; every other source leaves an existing reason alone.
 */
export function suppressionChange(
  stored: StoredSuppression | undefined,
  reason: string,
  at: string,
  { replace }: { replace: boolean },
): Record<string, string> | null {
  if (!stored) return { reason, ts: at }
  const isHard = (r: string) => HARD_SUPPRESSIONS.includes(r)
  const hasHard = isHard(strongestReason(stored))
  if (replace) {
    const keep = hasHard && !text(stored.hard_reason) && !isHard(reason) ? { hard_reason: text(stored.reason), hard_at: text(stored.ts) } : {}
    return { reason, ts: at, ...keep }
  }
  return isHard(reason) && !hasHard ? { hard_reason: reason, hard_at: at } : null
}

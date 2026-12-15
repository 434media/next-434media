import { createHash } from "node:crypto"
import { getMailchimpConfig } from "./mailchimp-config"

/**
 * Writes a person's opt-out to the 434 Media audience in Mailchimp, so consent is the same in both places. The
 * unsubscribe link records the suppression in Firestore first (app/api/unsubscribe/route.ts), then calls this; the
 * hourly push retries any opt-out Mailchimp does not have yet (syncOptOuts, from app/api/cron/mailchimp-push).
 *
 * Until 2026-12-15 the unsubscribe route did this inline, and a function of its own named `process` hid Node's
 * `process`, so reading the API key threw and the opt-out never reached Mailchimp (found by the TSK-46 sign-up test).
 * Every outcome is now returned and logged, never swallowed. No address in any log line.
 */

export type OptOutOutcome = "unsubscribed" | "not-member" | "resubscribed" | "refused" | "failed" | "not-configured"

/** The suppression reason the unsubscribe link writes (app/api/unsubscribe/route.ts). */
export const UNSUBSCRIBE_LINK_REASON = "unsubscribe-link"

/**
 * What Mailchimp's answer to the PATCH means. 2xx: it has the opt-out. 404: no member for the address, so nobody to
 * email. Another 4xx (a cleaned or archived member, an invalid request): it will not change on a retry. 401, 403, 429,
 * 5xx: try again later.
 */
export function optOutOutcomeFor(status: number): OptOutOutcome {
  if (status >= 200 && status < 300) return "unsubscribed"
  if (status === 404) return "not-member"
  if (status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429) return "refused"
  return "failed"
}

/** Settled outcomes are not retried. "failed" and "not-configured" are. */
export function optOutSettled(outcome: unknown): boolean {
  return outcome === "unsubscribed" || outcome === "not-member" || outcome === "resubscribed" || outcome === "refused"
}

/**
 * True when the member confirmed a subscription after `since` (the suppression's time): a later, explicit opt-in that a
 * late write-back must not undo. Mailchimp's `timestamp_opt` is when the member confirmed; empty means never.
 */
export function optedInAfter(member: { status?: unknown; timestamp_opt?: unknown } | null, since: string): boolean {
  if (!member || member.status !== "subscribed") return false
  const opted = Date.parse(String(member.timestamp_opt ?? ""))
  const at = Date.parse(since)
  return Number.isFinite(opted) && Number.isFinite(at) && opted > at
}

/**
 * Sets the address to unsubscribed in the 434 Media audience. Never throws. With `unlessOptedInAfter` (a retry, not the
 * click itself), the member is read first and left alone if they confirmed a subscription after that time.
 */
export async function writeOptOutToMailchimp(
  email: string,
  fetchImpl: typeof fetch = fetch,
  { unlessOptedInAfter }: { unlessOptedInAfter?: string } = {},
): Promise<OptOutOutcome> {
  const config = getMailchimpConfig()
  const audienceId = config?.defaultListId
  if (!config || !audienceId) {
    console.error("[mailchimp-opt-out] MAILCHIMP_API_KEY or the 434 Media audience ID is not set; opt-out not written")
    return "not-configured"
  }
  const hash = createHash("md5").update(email.trim().toLowerCase()).digest("hex")
  const memberUrl = `https://${config.serverPrefix}.api.mailchimp.com/3.0/lists/${encodeURIComponent(audienceId)}/members/${hash}`
  try {
    if (unlessOptedInAfter) {
      const read = await fetchImpl(`${memberUrl}?fields=status,timestamp_opt`, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!read.ok) {
        const outcome = optOutOutcomeFor(read.status)
        if (outcome !== "not-member") console.error(`[mailchimp-opt-out] member read returned ${read.status} (${outcome})`)
        return outcome
      }
      if (optedInAfter(await read.json().catch(() => null), unlessOptedInAfter)) {
        console.warn("[mailchimp-opt-out] member confirmed a subscription after the opt-out; left as it is")
        return "resubscribed"
      }
    }
    const res = await fetchImpl(
      memberUrl,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "unsubscribed" }),
        signal: AbortSignal.timeout(10_000),
      },
    )
    const outcome = optOutOutcomeFor(res.status)
    if (outcome !== "unsubscribed") console.error(`[mailchimp-opt-out] Mailchimp returned ${res.status} (${outcome})`)
    return outcome
  } catch (err) {
    console.error("[mailchimp-opt-out] request failed:", err instanceof Error ? err.name : "unknown")
    return "failed"
  }
}

export interface OptOutSyncDeps {
  /** Unsubscribe-link suppressions whose opt-out is not settled in Mailchimp yet, with each suppression's time. */
  pending: () => Promise<Array<{ email: string; since: string }>>
  write: (email: string, since: string) => Promise<OptOutOutcome>
  record: (email: string, outcome: OptOutOutcome) => Promise<void>
  now?: () => number
}

export interface OptOutSyncResult {
  pending: number
  written: number
  settled: number
  failed: number
  /** Left for the next run: the time budget ran out. */
  deferred: number
}

/**
 * Writes each pending opt-out to Mailchimp and records the outcome on its suppression, until `budgetMs` runs out.
 * A dry run only counts. Safe to repeat: a settled record drops out of `pending`.
 */
export async function syncOptOuts(
  deps: OptOutSyncDeps,
  { dryRun = false, budgetMs = 60_000 }: { dryRun?: boolean; budgetMs?: number } = {},
): Promise<OptOutSyncResult> {
  const now = deps.now ?? Date.now
  const rows = await deps.pending()
  const result: OptOutSyncResult = { pending: rows.length, written: 0, settled: 0, failed: 0, deferred: 0 }
  if (dryRun) return result
  const stopAt = now() + budgetMs
  for (const [i, { email, since }] of rows.entries()) {
    if (now() >= stopAt) {
      result.deferred = rows.length - i
      break
    }
    const outcome = await deps.write(email, since)
    result.written++
    if (optOutSettled(outcome)) result.settled++
    else result.failed++
    await deps.record(email, outcome)
  }
  return result
}

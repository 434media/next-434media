import { createHash } from "node:crypto"
import { WORKING, type McuDraft, type McuJob } from "./store"

/**
 * The limit on starting Generate batches, per person (security log CP-8; the founder approved these values on
 * 2026-12-01). Change a value here and nowhere else:
 *   maxRunning — batches one person may have running at once; another press is refused until one finishes.
 *   perHour    — batches one person may start in any rolling hour.
 * A batch counts as running while research is under way or any of its drafts is still being worked on. A batch
 * waiting only on its requester (an ICYMI roundup's choice) is not running. staleMs bounds the wait: a batch started
 * longer ago than that no longer blocks a new one, so a stuck run cannot lock its requester out.
 */
export const GENERATE_LIMIT = { maxRunning: 1, perHour: 10, staleMs: 2 * 3_600_000 } as const
export type GenerateLimit = { maxRunning: number; perHour: number; staleMs: number }

const HOUR_MS = 3_600_000

/** One start, as the per-person record keeps it. */
export interface GenerateStart { jobId: string; at: number }

/** Whether a batch is still running: research under way, or a draft still in a working step. */
export function batchRunning(job: Pick<McuJob, "status"> | null, drafts: Pick<McuDraft, "status">[]): boolean {
  if (!job) return false
  if (job.status === "researching") return true
  return job.status === "drafting" && drafts.some(d => WORKING.includes(d.status))
}

/** The starts that still matter at nowMs: those inside the hour, or recent enough to be running. */
export function recentStarts(starts: readonly GenerateStart[], nowMs: number, limit: GenerateLimit = GENERATE_LIMIT): GenerateStart[] {
  const keep = Math.max(HOUR_MS, limit.staleMs)
  return starts.filter(s => typeof s?.at === "number" && typeof s?.jobId === "string" && nowMs - s.at < keep)
}

/** The starts whose batch could still be running, so the caller reads their job and drafts. */
export function startsToCheck(starts: readonly GenerateStart[], nowMs: number, limit: GenerateLimit = GENERATE_LIMIT): GenerateStart[] {
  return starts.filter(s => nowMs - s.at < limit.staleMs)
}

/**
 * Whether a new batch may start. running: how many of this person's batches are running now. Returns null when it
 * may, or the reason, worded for the Generate panel, when it may not.
 */
export function generateRefusal(starts: readonly GenerateStart[], running: number, nowMs: number, limit: GenerateLimit = GENERATE_LIMIT): string | null {
  if (running >= limit.maxRunning) {
    return limit.maxRunning === 1
      ? "A Generate batch you started is still running. Try again when it finishes; its drafts arrive in Review."
      : `${running} Generate batches you started are still running. Try again when one finishes.`
  }
  const inHour = starts.filter(s => nowMs - s.at < HOUR_MS).sort((a, b) => a.at - b.at)
  if (inHour.length >= limit.perHour) {
    const freesAt = inHour[inHour.length - limit.perHour].at + HOUR_MS
    const minutes = Math.max(1, Math.ceil((freesAt - nowMs) / 60_000))
    return `You have started ${limit.perHour} Generate batches in the last hour. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`
  }
  return null
}

/** The per-person record's id: a hash of the lower-cased email, so no address is written into a document id. */
export function generateLimitDocId(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 40)
}

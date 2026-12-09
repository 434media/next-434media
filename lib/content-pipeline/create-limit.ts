import { generateLimitDocId } from "./generate-limit"

/**
 * The per-person limit on the Create table's paid actions (security log SW-26, register TSK-14; the founder's "add Create
 * limit", 2026-12-03). Human+ (POST /api/admin/content/generate-copy) spends model credit; Run job
 * (POST /api/admin/content/create-run) spends Canva credit and model credit. Neither capped how often one person ran it.
 * The pattern is Generate's (CP-8, lib/content-pipeline/generate-limit.ts): one record per person, read and written in a
 * transaction, so two presses at once are serialized. Change a value here and nowhere else:
 *   maxRunning — runs one person may have going at once; another press is refused until one ends.
 *   perHour    — runs one person may start in any rolling hour.
 *   perDay     — runs one person may start in any rolling 24 hours.
 *   staleMs    — a run started longer ago than this no longer counts as going (past the route's maxDuration), so a run
 *                that died cannot lock its person out.
 * Run job is counted once per row: asking again for a row already started in the last day (the table's resume while
 * Canva imports a video, or a retry) is not a new start.
 *
 * Proposed values, for the founder to confirm on the pull request: Human+ 3 at once, 30 an hour, 100 a day; Run job
 * 2 at once, 20 rows an hour, 60 a day.
 */
export type CreateLimitScope = "generate-copy" | "create-run"

export interface CreateLimit {
  label: string
  maxRunning: number
  perHour: number
  perDay: number
  staleMs: number
}

export const CREATE_LIMITS: Record<CreateLimitScope, CreateLimit> = {
  "generate-copy": { label: "Human+", maxRunning: 3, perHour: 30, perDay: 100, staleMs: 6 * 60_000 },
  "create-run": { label: "Run job", maxRunning: 2, perHour: 20, perDay: 60, staleMs: 15 * 60_000 },
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

export interface CreateStart { key: string; at: number }
export interface CreateRunning { id: string; key: string; at: number }
export interface CreateLimitRecord { starts: CreateStart[]; running: CreateRunning[] }

/** The stored record, with only the entries that still matter at nowMs. */
export function currentRecord(stored: unknown, nowMs: number, limit: CreateLimit): CreateLimitRecord {
  const r = (stored ?? {}) as { starts?: unknown; running?: unknown }
  const starts = (Array.isArray(r.starts) ? r.starts : []).filter(
    (s): s is CreateStart => typeof s?.key === "string" && typeof s?.at === "number" && nowMs - s.at < DAY_MS,
  )
  const running = (Array.isArray(r.running) ? r.running : []).filter(
    (s): s is CreateRunning => typeof s?.id === "string" && typeof s?.key === "string" && typeof s?.at === "number" && nowMs - s.at < limit.staleMs,
  )
  return { starts, running }
}

const minutesUntil = (ms: number) => Math.max(1, Math.ceil(ms / 60_000))
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/**
 * Whether one more run may start. `key` names what is run (Run job: the row id; Human+: the press itself). Returns the
 * reason, worded for the Create table, or the record to store with this run added.
 */
export function createLimitDecision(
  scope: CreateLimitScope,
  stored: unknown,
  key: string,
  runId: string,
  nowMs: number,
  limit: CreateLimit = CREATE_LIMITS[scope],
): { refused: string } | { record: CreateLimitRecord; repeat: boolean } {
  const rec = currentRecord(stored, nowMs, limit)
  const repeat = rec.starts.some((s) => s.key === key)
  if (rec.running.length >= limit.maxRunning) {
    return { refused: `${limit.label}: ${plural(rec.running.length, "run")} you started ${rec.running.length === 1 ? "is" : "are"} still going. Try again when ${rec.running.length === 1 ? "it ends" : "one ends"}.` }
  }
  if (!repeat) {
    const inHour = rec.starts.filter((s) => nowMs - s.at < HOUR_MS).sort((a, b) => a.at - b.at)
    if (inHour.length >= limit.perHour) {
      const freesAt = inHour[inHour.length - limit.perHour].at + HOUR_MS
      return { refused: `${limit.label}: you have started ${limit.perHour} in the last hour. Try again in ${plural(minutesUntil(freesAt - nowMs), "minute")}.` }
    }
    const inDay = [...rec.starts].sort((a, b) => a.at - b.at)
    if (inDay.length >= limit.perDay) {
      const freesAt = inDay[inDay.length - limit.perDay].at + DAY_MS
      const hours = Math.max(1, Math.ceil((freesAt - nowMs) / HOUR_MS))
      return { refused: `${limit.label}: you have started ${limit.perDay} in the last 24 hours. Try again in ${plural(hours, "hour")}.` }
    }
  }
  return {
    repeat,
    record: {
      starts: repeat ? rec.starts : [...rec.starts, { key, at: nowMs }],
      running: [...rec.running, { id: runId, key, at: nowMs }],
    },
  }
}

/** The record once a run has ended. */
export function endRun(stored: unknown, runId: string, nowMs: number, limit: CreateLimit): CreateLimitRecord {
  const rec = currentRecord(stored, nowMs, limit)
  return { starts: rec.starts, running: rec.running.filter((r) => r.id !== runId) }
}

/** One person's record for one scope, read and written in a transaction. */
export interface CreateLimitStore {
  transact<R>(docId: string, fn: (stored: unknown) => { record?: CreateLimitRecord; result: R }): Promise<R>
}

/** The record's id: the scope and a hash of the lower-cased email, so no address is written into a document id. */
export const createLimitDocId = (scope: CreateLimitScope, email: string) => `${scope}__${generateLimitDocId(email)}`

/** Starts a run if the limit allows it. Returns the refusal, or null when it may go (call endCreate when it ends). */
export async function startCreate(store: CreateLimitStore, scope: CreateLimitScope, email: string, key: string, runId: string, nowMs: number): Promise<string | null> {
  return store.transact(createLimitDocId(scope, email), (stored) => {
    const d = createLimitDecision(scope, stored, key, runId, nowMs)
    return "refused" in d ? { result: d.refused } : { record: d.record, result: null }
  })
}

export async function endCreate(store: CreateLimitStore, scope: CreateLimitScope, email: string, runId: string, nowMs: number): Promise<void> {
  await store.transact(createLimitDocId(scope, email), (stored) => ({ record: endRun(stored, runId, nowMs, CREATE_LIMITS[scope]), result: undefined }))
}

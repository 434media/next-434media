import { type NextRequest } from "next/server"
import { CRON_RUNS_COLLECTION, runCronJob } from "@/lib/cron-auth"
import { CRON_HEARTBEATS_COLLECTION, readCronHeartbeats } from "@/lib/cron-heartbeat"
import { ALERT_EMAIL_ENV, alertRecipients, alertSubject, failedJobs, missedCrons, runsSince, type CronEntry, type FailedJob, type FinishedRun, type Missed } from "@/lib/cron-watchdog"
import { getDb } from "@/lib/firebase-admin"
import { founderEmails } from "@/lib/founder-guard"
import { QUEUES, QUEUE_READ_LIMIT, heartbeatDue, overdueQueues, readQueue, type QueueAlert, type QueueReading } from "@/lib/queue-age"
import { DEFAULT_FROM, assertVerifiedSender, getResend } from "@/lib/resend"
import vercelConfig from "@/vercel.json"

export const runtime = "nodejs"
export const maxDuration = 60

/** The watchdog runs hourly; a slot that became overdue within the last check window is reported once. */
const CHECK_WINDOW_MS = 60 * 60_000
/** An overdue queue is reported again at most once a day while it stays overdue. */
const QUEUE_REPEAT_MS = 24 * 60 * 60_000
/** More finished runs than a day of every schedule makes (about 2,200, most of them the one-minute pipeline's). */
const RUNS_READ_LIMIT = 4000
/** The watchdog's own state: when it last sent the heartbeat, read the finished runs, and reported each queue and job. */
const STATE_DOC = { collection: "watchdog_state", id: "founder-channel" }

/**
 * GET /api/cron/cron-watchdog (hourly, vercel.json). Four checks, one alert email to ADMIN_ALERT_EMAIL, or, when that
 * holds no address, to the founder channel (ADMIN_FOUNDER_EMAIL, the Intake SOP's founder channel). Every subject starts
 * "[434 alert]" so the alerts can be filtered:
 *  - **never fired:** the crons that should have fired and did not (lib/cron-watchdog.ts);
 *  - **failed:** the crons that ran and ended in an error, or with part of their work undone, since the last check
 *    (cron_runs), each job reported at most about once a day;
 *  - **queue age:** work waiting past its queue's limit (lib/queue-age.ts), each queue reported at most once a day;
 *  - **heartbeat:** once a day, after 13:00 UTC, a short all-clear even when nothing is wrong, so a broken alert path
 *    shows as a missing email rather than as silence.
 * Its own run is recorded in cron_runs like any job, and its own heartbeat is what /api/cron-health reports, so the
 * watchdog is watched too (a GitHub Actions schedule).
 */
export async function GET(request: NextRequest) {
  return runCronJob("cron-watchdog", request, async () => {
    const now = new Date()
    const db = getDb()
    const crons = (vercelConfig as { crons?: CronEntry[] }).crons ?? []
    const heartbeats = await readCronHeartbeats()
    const self = heartbeats.get("cron-watchdog")
    const watchingSince = self?.firstFiredAt ? new Date(self.firstFiredAt) : null
    const missed = missedCrons(crons, heartbeats, watchingSince, now, new Date(now.getTime() - CHECK_WINDOW_MS))

    const readings: QueueReading[] = []
    const unreadable: string[] = []
    for (const q of QUEUES) {
      try {
        const snap = await db.collection(q.collection).where(q.where.field, "==", q.where.equals).limit(QUEUE_READ_LIMIT).get()
        readings.push(readQueue(q, snap.docs.map((d) => d.data())))
      } catch (e) {
        unreadable.push(`${q.name}: ${(e as Error).message}`)
      }
    }
    const stateRef = db.collection(STATE_DOC.collection).doc(STATE_DOC.id)
    const state = ((await stateRef.get()).data() ?? {}) as { heartbeatAt?: string; queueAlertedAt?: Record<string, string>; runsReadAt?: string; failureAlertedAt?: Record<string, string> }
    const alerted = state.queueAlertedAt ?? {}
    const overdue = overdueQueues(readings, now).filter((a) => !alerted[a.queue] || now.getTime() - Date.parse(alerted[a.queue]) >= QUEUE_REPEAT_MS)
    const failureAlerted = state.failureAlertedAt ?? {}
    let failed: FailedJob[] = []
    let runsReadAt: string | null = null
    try {
      const snap = await db.collection(CRON_RUNS_COLLECTION).where("finishedAt", ">=", runsSince(state.runsReadAt, now)).select("job", "status", "message", "finishedAt").limit(RUNS_READ_LIMIT).get()
      failed = failedJobs(snap.docs.map((d) => d.data() as FinishedRun), crons, failureAlerted, now)
      runsReadAt = now.toISOString()
    } catch (e) {
      unreadable.push(`finished runs (${CRON_RUNS_COLLECTION}): ${(e as Error).message}`)
    }
    const sendHeartbeat = heartbeatDue(now, state.heartbeatAt ?? null)

    const detail = { crons: crons.length, heartbeats: heartbeats.size, watchingSince: watchingSince?.toISOString() ?? null, missed, failed, queues: readings.map((r) => ({ queue: r.queue.name, waiting: r.waiting, oldestAt: r.oldestAt, truncated: r.truncated })), overdue, unreadable, heartbeat: sendHeartbeat }
    const problem = missed.length || failed.length || overdue.length || unreadable.length
    if (!problem && !sendHeartbeat) {
      await stateRef.set({ runsReadAt }, { merge: true })
      return { message: `All ${crons.length} crons fired on schedule, none failed; no queue overdue`, detail }
    }

    const to = alertRecipients(process.env, founderEmails)
    if (!to.length) return { status: "error" as const, message: `Something to report, and neither ${ALERT_EMAIL_ENV} nor ADMIN_FOUNDER_EMAIL holds an address to tell`, detail }
    assertVerifiedSender(DEFAULT_FROM)
    const { error } = await getResend().emails.send({ from: DEFAULT_FROM, to, subject: subject(missed, failed, overdue, unreadable), text: body(missed, failed, overdue, unreadable, readings, crons.length) })
    if (error) throw new Error(`Resend send failed: ${error.message ?? JSON.stringify(error)}`)
    const at = now.toISOString()
    // Written only once the email is out, so a failed send reports the same runs again at the next check.
    await stateRef.set({
      ...(sendHeartbeat ? { heartbeatAt: at } : {}),
      ...(runsReadAt ? { runsReadAt } : {}),
      queueAlertedAt: { ...alerted, ...Object.fromEntries(overdue.map((a) => [a.queue, at])) },
      failureAlertedAt: { ...failureAlerted, ...Object.fromEntries(failed.map((f) => [f.job, at])) },
    }, { merge: true })
    // What is reported is the thing being watched, not a failure of this job: the run succeeded in telling someone.
    return { message: problem ? `Alerted: ${[...missed.map((m) => `${m.job} missed`), ...failed.map((f) => `${f.job} failed`), ...overdue.map((q) => `${q.queue} overdue`), ...unreadable.map(() => "something unreadable")].join(", ")}` : "Daily heartbeat sent", detail }
  })
}

function subject(missed: Missed[], failed: FailedJob[], overdue: QueueAlert[], unreadable: string[]): string {
  const parts: string[] = []
  if (missed.length) parts.push(missed.length === 1 ? `${missed[0].job} did not fire` : `${missed.length} crons did not fire`)
  if (failed.length) parts.push(failed.length === 1 ? `${failed[0].job} ${failed[0].status === "partial" ? "finished only part of its work" : "failed"}` : `${failed.length} crons failed`)
  if (overdue.length) parts.push(overdue.length === 1 ? `${overdue[0].queue} waiting ${overdue[0].ageHours}h` : `${overdue.length} queues overdue`)
  if (unreadable.length) parts.push(`${unreadable.length} could not be read`)
  return alertSubject(parts.length ? `Watchdog: ${parts.join("; ")}` : "Watchdog: all clear (daily heartbeat)")
}

function body(missed: Missed[], failed: FailedJob[], overdue: QueueAlert[], unreadable: string[], readings: QueueReading[], cronCount: number): string {
  const lines: string[] = []
  if (missed.length) {
    lines.push("These automatic jobs were due and have not fired since:", "")
    lines.push(...missed.map((m) => `- ${m.job} (schedule "${m.schedule}", UTC): due ${m.dueAt}; last fired ${m.lastFiredAt ?? "never, since the watchdog began"}`))
    lines.push("", "These did not start at all. Check the project's Cron Jobs", `settings in Vercel and the job's route. Heartbeats: Firestore ${CRON_HEARTBEATS_COLLECTION}.`, "")
  }
  if (failed.length) {
    lines.push("These automatic jobs ran and did not finish their work:", "")
    lines.push(...failed.map((f) => `- ${f.job}: ${f.failed} of ${f.runs} run${f.runs === 1 ? "" : "s"} since the last check; the latest, at ${f.at}, ended "${f.status}": ${f.message || "no message"}${f.recovered ? " (a later run succeeded)" : ""}`))
    lines.push("", `Details: Firestore ${CRON_RUNS_COLLECTION}. Each job is reported again at most about once a day while it keeps failing.`, "")
  }
  if (overdue.length) {
    lines.push("Work waiting past its limit:", "")
    lines.push(...overdue.map((q) => `- ${q.queue}: ${q.waiting}${q.truncated ? "+" : ""} ${q.what}; the oldest has waited ${q.ageHours} h (limit ${q.limitHours} h), since ${q.oldestAt}`))
    lines.push("", "Each queue is reported again at most once a day while it stays overdue.", "")
  }
  if (unreadable.length) lines.push("What the watchdog could not read:", "", ...unreadable.map((u) => `- ${u}`), "")
  if (!missed.length && !failed.length && !overdue.length && !unreadable.length) {
    lines.push(`All clear. ${cronCount} crons are watched; none missed or failed since the last check. Queues now:`, "")
    lines.push(...readings.map((r) => `- ${r.queue.name}: ${r.waiting}${r.truncated ? "+" : ""} waiting${r.oldestAt ? `, oldest since ${r.oldestAt}` : ""}`))
    lines.push("", "This message comes once a day so that a broken alert path shows as a missing email.", "")
  }
  lines.push("Sent by the cron watchdog (app/api/cron/cron-watchdog), which checks every hour.")
  return lines.join("\n")
}

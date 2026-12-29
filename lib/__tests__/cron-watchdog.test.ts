/**
 * The cron watchdog's decision (lib/cron-watchdog.ts, V1 item 2): schedules, due times, grace, which jobs missed, and
 * which ran and failed; and that every scheduled job says when it failed. Pure; the route's Firestore read and email are
 * not exercised here.
 * Run: tsx --test lib/__tests__/cron-watchdog.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import vercelConfig from "../../vercel.json"
import { runStatus } from "../cron-auth"
import { ALERT_SUBJECT_PREFIX, FAILURE_REPEAT_MS, RUNS_LOOKBACK_MS, RUNS_OVERLAP_MS, alertRecipients, alertSubject, failedJobs, graceMs, jobOf, lastDue, missedCrons, parseCron, runsSince, type CronEntry, type FinishedRun, type Heartbeat } from "../cron-watchdog"
import { pushRunStatus } from "../mailchimp-push-plan"

const at = (iso: string) => new Date(iso)
const beats = (...b: [string, string, string?][]) => new Map<string, Heartbeat>(b.map(([job, last, first]) => [job, { job, lastFiredAt: last, ...(first ? { firstFiredAt: first } : {}) }]))

test("every schedule in vercel.json parses, and the watchdog is one of them", () => {
  const crons = (vercelConfig as { crons: CronEntry[] }).crons
  for (const c of crons) assert.ok(lastDue(c.schedule, at("2026-11-10T12:00:00Z")), c.path)
  assert.ok(crons.some((c) => jobOf(c.path) === "cron-watchdog"))
  // Every cron route has a schedule, and no schedule names a route that runs nothing.
  assert.equal(new Set(crons.map((c) => jobOf(c.path))).size, crons.length)
})

test("parseCron: the forms vercel.json uses, in UTC, and refuses what it cannot read", () => {
  assert.ok(parseCron("*/15 * * * *")(at("2026-11-10T12:45:00Z")))
  assert.ok(!parseCron("*/15 * * * *")(at("2026-11-10T12:44:00Z")))
  assert.ok(parseCron("0 13 * * 1-5")(at("2026-11-13T13:00:00Z"))) // Friday
  assert.ok(!parseCron("0 13 * * 1-5")(at("2026-11-14T13:00:00Z"))) // Saturday
  assert.ok(parseCron("0 12 * * 1")(at("2026-11-09T12:00:00Z"))) // Monday
  assert.ok(parseCron("0 0 * * 7")(at("2026-11-15T00:00:00Z"))) // 7 is Sunday too
  assert.ok(parseCron("0 9,21 1 * *")(at("2026-12-01T21:00:00Z")))
  for (const bad of ["* * * *", "60 * * * *", "@daily", "0 9 * JAN *", "*/0 * * * *"]) assert.throws(() => parseCron(bad), bad)
})

test("lastDue and grace", () => {
  assert.equal(lastDue("0 8 * * *", at("2026-11-10T07:59:00Z"))?.toISOString(), "2026-11-09T08:00:00.000Z")
  assert.equal(lastDue("0 13 * * 1", at("2026-11-10T00:00:00Z"))?.toISOString(), "2026-11-09T13:00:00.000Z")
  assert.equal(lastDue("* * * * *", at("2026-11-10T07:59:42Z"))?.toISOString(), "2026-11-10T07:59:00.000Z")
  assert.equal(graceMs("* * * * *", at("2026-11-10T07:59:00Z")), 15 * 60_000)
  assert.equal(graceMs("0 * * * *", at("2026-11-10T07:00:00Z")), 75 * 60_000)
  assert.equal(graceMs("0 8 * * *", at("2026-11-10T08:00:00Z")), 75 * 60_000)
})

test("a daily job that fired is fine; one that did not is missed once its grace has passed", () => {
  const crons = [{ path: "/api/cron/ga4-snapshot", schedule: "0 8 * * *" }]
  const since = at("2026-11-01T00:00:00Z")
  // Fired at 08:02: fine all day.
  assert.deepEqual(missedCrons(crons, beats(["ga4-snapshot", "2026-11-10T08:02:00Z"]), since, at("2026-11-10T12:00:00Z")), [])
  // Last fired yesterday. Within grace (09:00) nothing is said; after it (09:30) it is missed.
  const stale = beats(["ga4-snapshot", "2026-11-09T08:01:00Z"])
  assert.deepEqual(missedCrons(crons, stale, since, at("2026-11-10T09:00:00Z")), [])
  const m = missedCrons(crons, stale, since, at("2026-11-10T09:30:00Z"))
  assert.deepEqual(m, [{ job: "ga4-snapshot", schedule: "0 8 * * *", dueAt: "2026-11-10T08:00:00.000Z", lastFiredAt: "2026-11-09T08:01:00Z" }])
})

test("an hourly watchdog reports a missed daily run once, and a stopped per-minute job every check", () => {
  const daily = [{ path: "/api/cron/ga4-snapshot", schedule: "0 8 * * *" }]
  const stale = beats(["ga4-snapshot", "2026-11-09T08:01:00Z"])
  const since = at("2026-11-01T00:00:00Z")
  const check = (iso: string) => missedCrons(daily, stale, since, at(iso), new Date(at(iso).getTime() - 3_600_000)).length
  assert.equal(check("2026-11-10T09:30:00Z"), 1) // overdue at 09:15: new in this hour
  assert.equal(check("2026-11-10T10:30:00Z"), 0) // the same miss: already told
  const minute = [{ path: "/api/cron/content-pipeline", schedule: "* * * * *" }]
  const dead = beats(["content-pipeline", "2026-11-10T06:00:00Z"])
  for (const iso of ["2026-11-10T09:30:00Z", "2026-11-10T10:30:00Z"]) assert.equal(missedCrons(minute, dead, since, at(iso), new Date(at(iso).getTime() - 3_600_000)).length, 1, iso)
})

test("a job with no heartbeat is missed only once the watchdog was watching before it was due", () => {
  const weekly = [{ path: "/api/cron/weekly-digest", schedule: "0 13 * * 1" }]
  // Watching since Tuesday: last Monday's slot predates it, so nothing is claimed.
  assert.deepEqual(missedCrons(weekly, beats(), at("2026-11-10T10:00:00Z"), at("2026-11-12T10:00:00Z")), [])
  // Watching since the week before: Monday's slot passed with no beat.
  assert.equal(missedCrons(weekly, beats(), at("2026-11-02T00:00:00Z"), at("2026-11-12T10:00:00Z"))[0]?.lastFiredAt, null)
  // Not yet watching at all: nothing is claimed.
  assert.deepEqual(missedCrons(weekly, beats(), null, at("2026-11-12T10:00:00Z")), [])
})

test("the watchdog does not report itself", () => {
  const crons = [{ path: "/api/cron/cron-watchdog", schedule: "30 * * * *" }]
  assert.deepEqual(missedCrons(crons, beats(), at("2026-01-01T00:00:00Z"), at("2026-11-10T12:00:00Z")), [])
})

test("alerts go to ADMIN_ALERT_EMAIL when it holds an address, and to the founder channel otherwise", () => {
  const founder = () => ["founder@example.com"]
  assert.deepEqual(alertRecipients({ ADMIN_ALERT_EMAIL: "Alerts@Example.com, ops@example.com" }, founder), ["alerts@example.com", "ops@example.com"])
  assert.deepEqual(alertRecipients({ ADMIN_ALERT_EMAIL: "alerts@example.com, not-an-address" }, founder), ["alerts@example.com"])
  assert.deepEqual(alertRecipients({}, founder), ["founder@example.com"])
  assert.deepEqual(alertRecipients({ ADMIN_ALERT_EMAIL: "  " }, founder), ["founder@example.com"])
  assert.deepEqual(alertRecipients({ ADMIN_ALERT_EMAIL: "nobody, still-nobody@" }, founder), ["founder@example.com"])
  assert.deepEqual(alertRecipients({}, () => []), [])
})

test("the alert address never changes who signs in as the founder", () => {
  // ADMIN_ALERT_EMAIL is read only for the watchdog's recipients; the founder list is the fallback, untouched.
  let asked = 0
  alertRecipients({ ADMIN_ALERT_EMAIL: "alerts@example.com" }, () => { asked++; return ["founder@example.com"] })
  assert.equal(asked, 0)
})

test("every watchdog subject starts with the alert prefix", () => {
  assert.equal(ALERT_SUBJECT_PREFIX, "[434 alert]")
  assert.equal(alertSubject("Watchdog: all clear (daily heartbeat)"), "[434 alert] Watchdog: all clear (daily heartbeat)")
  assert.ok(alertSubject("Watchdog: feed-publish did not fire").startsWith("[434 alert] "))
})

// ---- jobs that ran and failed ----
const DAILY: CronEntry[] = [{ path: "/api/cron/ga4-snapshot", schedule: "0 8 * * *" }, { path: "/api/cron/feed-publish", schedule: "*/15 * * * *" }]
const run = (job: string, status: string, finishedAt: string, message?: string): FinishedRun => ({ job, status, finishedAt, ...(message ? { message } : {}) })

test("runStatus: none failed is a success, some is partial, all is an error, and an empty list is a success", () => {
  assert.deepEqual([runStatus(0, 7), runStatus(1, 7), runStatus(7, 7), runStatus(1, 1), runStatus(0, 0)], ["success", "partial", "error", "error", "success"])
})

test("a Mailchimp push is partial when a member was refused, or an opt-out failed or could not be read", () => {
  const push = { errors: 0, markedRemoved: 0, markedInvalid: 0 }
  assert.equal(pushRunStatus(push, { failed: 0 }), "success")
  assert.equal(pushRunStatus(undefined, { failed: 0 }), "success") // a dry run pushes nothing
  assert.equal(pushRunStatus({ ...push, errors: 1 }, { failed: 0 }), "partial")
  assert.equal(pushRunStatus({ errors: 3, markedRemoved: 2, markedInvalid: 1 }, { failed: 0 }), "success") // each one settled
  assert.equal(pushRunStatus(push, { failed: 1 }), "partial")
  assert.equal(pushRunStatus(push, null), "partial")
})

test("a job that ran and did not succeed is reported, with its latest failure and whether it recovered", () => {
  const now = at("2026-12-28T13:30:00Z")
  assert.deepEqual(failedJobs([run("ga4-snapshot", "success", "2026-12-28T08:01:00Z")], DAILY, {}, now), [])
  const out = failedJobs([
    run("feed-publish", "partial", "2026-12-28T13:00:00Z", "Promoted 1/2"),
    run("feed-publish", "error", "2026-12-28T12:45:00Z", "first"),
    run("feed-publish", "success", "2026-12-28T13:15:00Z"),
    run("ga4-snapshot", "error", "2026-12-28T13:01:00Z", "0/7\n properties"),
  ], DAILY, {}, now)
  assert.deepEqual(out, [
    { job: "feed-publish", failed: 2, runs: 3, status: "partial", at: "2026-12-28T13:00:00Z", message: "Promoted 1/2", recovered: true },
    { job: "ga4-snapshot", failed: 1, runs: 1, status: "error", at: "2026-12-28T13:01:00Z", message: "0/7 properties", recovered: false },
  ])
})

test("only scheduled jobs are reported: a publish a person started tells them itself", () => {
  assert.deepEqual(failedJobs([run("owned-meta-publish", "partial", "2026-12-28T13:00:00Z")], DAILY, {}, at("2026-12-28T13:30:00Z")), [])
})

test("a job that keeps failing is told about once a day, and a daily job every day", () => {
  const told = { "feed-publish": "2026-12-28T13:30:00.000Z", "ga4-snapshot": "2026-12-28T08:30:40.000Z" }
  const again = (iso: string, job: string) => failedJobs([run(job, "error", iso)], DAILY, told, at(iso)).length
  assert.equal(again("2026-12-28T14:30:00Z", "feed-publish"), 0)
  assert.equal(again("2026-12-29T09:30:00Z", "feed-publish"), 1)
  // Read a little less than 24 hours after its last report: the next daily failure is still told.
  assert.equal(again("2026-12-29T08:30:10Z", "ga4-snapshot"), 1)
  assert.ok(FAILURE_REPEAT_MS < 24 * 3_600_000)
})

test("each read starts just before the last one, an hour back at first, and never more than a day back", () => {
  const now = at("2026-12-28T13:30:00.000Z")
  const back = (iso: string) => now.getTime() - Date.parse(iso)
  assert.equal(back(runsSince("2026-12-28T12:30:00.000Z", now)), 3_600_000 + RUNS_OVERLAP_MS)
  assert.equal(back(runsSince(undefined, now)), 3_600_000 + RUNS_OVERLAP_MS)
  assert.equal(back(runsSince("2026-12-20T00:00:00.000Z", now)), RUNS_LOOKBACK_MS)
})

/** Scheduled jobs that need no `status` of their own, and why. A new job reports one, or is added here with its reason. */
const NO_STATUS: Record<string, string> = {
  "skill-scout": "one pass: it finishes or throws, and a throw is an error",
  "stale-opportunity-alert": "one email: it goes or throws",
  "lead-followup-digest": "retired by TSK-164",
  "owned-meta-continue": "the publisher's handler returns it (lib/owned-meta-tool-handler.ts continueOwnedMeta)",
}

test("every scheduled job says how it ended, so one that failed never reads as a success", () => {
  const silent = (vercelConfig as { crons: CronEntry[] }).crons
    .map((c) => jobOf(c.path))
    .filter((job) => !NO_STATUS[job] && !/\b(run|pushRun)Status\(|"partial"|"error"/.test(readFileSync(path.join(__dirname, "../../app/api/cron", job, "route.ts"), "utf8")))
  assert.deepEqual(silent, [])
})

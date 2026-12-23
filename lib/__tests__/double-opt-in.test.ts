/**
 * Offline. Review 2026-12-09, M2: double opt-in for the hourly Firestore → Mailchimp push and for broadcasts.
 *
 * - The push never changes an existing member's status. Mailchimp's batch endpoint documents `update_existing` as
 *   "Whether this batch operation will change existing members' subscription status" and has no `status_if_new`, so
 *   the push sends update_existing:false and tags existing members through the tag's static segment.
 * - A new sign-up is created "pending" (434's email_signups and VemosVamos' newsletter_signups); an event registrant's
 *   explicit opt-in stays "subscribed".
 * - The aimsatx database's email_signups are no longer pushed (founder, 2026-12-09).
 * - A broadcast reaches a sign-up-only contact only once Mailchimp reads them "subscribed".
 *
 * TSK-148: two of Mailchimp's answers to a tag request are not faults. An address that already carries the tag counts as
 * updated; one nobody has confirmed yet waits for the daily full pass. Any other refusal is an error, as before.
 *
 * Mailchimp is a fake `fetch`; no network.
 * Run: tsx --test lib/__tests__/double-opt-in.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pushMembersToMailchimp } from "../mailchimp-analytics"
import { mailchimpIntentForEmailSignup, mailchimpIntentForEventRegistration } from "../mailchimp-intent"
import { drainPending, isPushedSignup, newMemberStatus, nextSentSet, pendingMembers, type PlannedMember } from "../mailchimp-push-plan"
import { doubleOptInConfirmed, mailchimpConfirmed } from "../broadcast-recipients-plan"
import type { EventRegistration } from "../firestore-event-registrations"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")

type Call = { url: string; method: string; body: any }

/** The fake's two tags: the first exists in the audience, the second is created when first asked for. */
const SEGMENTS: Record<number, string> = { 11: "brand:434media", 12: "source:newsletter" }

/**
 * A fake Mailchimp: `existing` addresses are members already, with the status given; `tagged` lists the addresses that
 * already carry each tag. A tag request is answered as the production logs show (2026-12-19, TSK-148): a 400 when no
 * address in it is subscribed, and a 200 naming the addresses that already carry the tag. A request that mixes subscribed
 * and unsubscribed addresses has not been seen there, so the fake throws rather than guess Mailchimp's answer.
 */
function fakeMailchimp(existing: Record<string, string>, tagged: Record<string, string[]> = {}) {
  const calls: Call[] = []
  const statuses = { ...existing }
  const onTag = new Map(Object.values(SEGMENTS).map((name) => [name, new Set(tagged[name] ?? [])]))
  const fetchImpl = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? "GET"
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ url, method, body })
    const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) })
    if (method === "POST" && /\/lists\/[^/]+$/.test(url)) {
      const new_members: Array<{ email_address: string }> = []
      const updated_members: Array<{ email_address: string }> = []
      const errors: Array<{ email_address: string; error: string; error_code: string }> = []
      for (const m of body.members) {
        const e = m.email_address
        if (statuses[e] !== undefined) {
          if (body.update_existing) {
            statuses[e] = m.status // what Mailchimp documents update_existing to do
            updated_members.push({ email_address: e })
          } else {
            errors.push({ email_address: e, error: `${e} is already a list member. Use PUT to insert or update list members.`, error_code: "ERROR_CONTACT_EXISTS" })
          }
        } else {
          statuses[e] = m.status
          for (const t of m.tags ?? []) onTag.get(t)?.add(e)
          new_members.push({ email_address: e })
        }
      }
      return ok({ new_members, updated_members, errors })
    }
    if (method === "GET" && /\/segments\?/.test(url)) return ok({ segments: [{ id: 11, name: SEGMENTS[11] }] })
    if (method === "POST" && /\/segments$/.test(url)) {
      assert.equal(body.name, SEGMENTS[12], "the fake knows no other tag")
      return ok({ id: 12, name: body.name })
    }
    if (method === "POST" && /\/segments\/\d+$/.test(url)) {
      const asked: string[] = body.members_to_add
      const subscribed = asked.filter((e) => statuses[e] === "subscribed")
      if (!subscribed.length) return { ok: false, status: 400, statusText: "", json: async () => JSON.parse(NOT_SUBSCRIBED), text: async () => NOT_SUBSCRIBED }
      if (subscribed.length !== asked.length) throw new Error("fake Mailchimp: a mixed tag request has not been seen in the logs")
      const has = onTag.get(SEGMENTS[Number(url.split("/").pop())])!
      const already = asked.filter((e) => has.has(e))
      const added = asked.filter((e) => !has.has(e))
      for (const e of added) has.add(e)
      return ok({
        members_added: added.map((email_address) => ({ email_address })),
        errors: already.length ? [{ email_addresses: already, error: "Email addresses already exist in the static segment" }] : [],
      })
    }
    return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}), text: async () => "" }
  }
  return { calls, statuses, fetchImpl }
}

/** Mailchimp's 400 to a tag request in which no address is subscribed (production log, 2026-12-19 21:00Z). */
const NOT_SUBSCRIBED = JSON.stringify({
  title: "Invalid Resource",
  status: 400,
  errors: [{ field: "members_to_add", message: "None of the emails provided were subscribed to the list" }],
})

/** Runs against the fake, and collects what was logged with console.error (`answer` overrides the fake's own reply). */
async function withFakeMailchimp<T>(
  existing: Record<string, string>,
  run: () => Promise<T>,
  opts: { tagged?: Record<string, string[]>; answer?: (url: string) => unknown } = {},
) {
  const fake = fakeMailchimp(existing, opts.tagged)
  const realFetch = globalThis.fetch
  const realError = console.error
  const errorLogs: string[] = []
  process.env.MAILCHIMP_API_KEY ??= "test-us1"
  globalThis.fetch = (async (url: string, init?: { method?: string; body?: string }) => opts.answer?.(url) ?? fake.fetchImpl(url, init)) as unknown as typeof fetch
  console.error = (...args: unknown[]) => void errorLogs.push(args.map(String).join(" "))
  try {
    return { fake, errorLogs, result: await run() }
  } finally {
    globalThis.fetch = realFetch
    console.error = realError
  }
}

// Vercel kept 256 log lines of the 2026-12-22 full pass: two per request, so the run's own result was cut off (TSK-148).
test("TSK-148: a request Mailchimp accepts logs nothing, so a full pass's result is not cut off", async () => {
  const lines: string[] = []
  const real = { log: console.log, info: console.info, debug: console.debug }
  for (const level of ["log", "info", "debug"] as const) console[level] = (...args: unknown[]) => void lines.push(args.map(String).join(" "))
  try {
    const push = () => pushMembersToMailchimp("aud", [{ email: "member@example.com" }], "pending", ["brand:434media", "source:newsletter"])
    await withFakeMailchimp({ "member@example.com": "subscribed" }, push) // the first call sets up the client, which says so once
    lines.length = 0
    const { fake, errorLogs, result } = await withFakeMailchimp({ "member@example.com": "subscribed" }, push)
    assert.ok(fake.calls.length >= 3, "the push made its requests")
    assert.equal(result.updatedMembers, 1)
    assert.deepEqual([lines, errorLogs], [[], []])
  } finally {
    Object.assign(console, real)
  }
})

test("M2: the push leaves a pending member pending, and an unsubscribed one unsubscribed", async () => {
  const { fake, result } = await withFakeMailchimp(
    { "pending@example.com": "pending", "gone@example.com": "unsubscribed" },
    () =>
      pushMembersToMailchimp(
        "aud",
        [{ email: "pending@example.com" }, { email: "gone@example.com" }, { email: "new@example.com" }],
        "pending",
        ["brand:434media", "source:newsletter"],
      ),
  )
  assert.equal(fake.statuses["pending@example.com"], "pending", "a pending member was turned subscribed before confirming")
  assert.equal(fake.statuses["gone@example.com"], "unsubscribed")
  assert.equal(fake.statuses["new@example.com"], "pending", "a new sign-up starts pending")
  const batch = fake.calls.find((c) => c.method === "POST" && /\/lists\/aud$/.test(c.url))!
  assert.equal(batch.body.update_existing, false)
  for (const m of batch.body.members) assert.equal("status_if_new" in m, false, "status_if_new is not a batch field")
  // The existing members get the tags through each tag's segment, and nothing else.
  const tagged = fake.calls.filter((c) => /\/segments\/\d+$/.test(c.url))
  assert.equal(tagged.length, 2)
  for (const c of tagged) assert.deepEqual(Object.keys(c.body), ["members_to_add"])
  assert.deepEqual(tagged[0].body.members_to_add, ["pending@example.com", "gone@example.com"])
  assert.equal(result.newMembers, 1)
  // Neither is subscribed, so Mailchimp tags neither: they wait for the daily full pass (TSK-148).
  assert.equal(result.updatedMembers, 0)
  assert.equal(result.notSubscribed, 2)
  assert.deepEqual(result.errors, [])
})

const TAGS = ["brand:434media", "source:newsletter"]
const planned = (email: string): PlannedMember => ({ email, tags: TAGS, status: "pending" })
/** The hourly run over `plan`, through the real push. */
const drain = (plan: PlannedMember[]) =>
  drainPending(plan, (ms, tags) => pushMembersToMailchimp("aud", ms, "pending", tags), { deadline: Number.POSITIVE_INFINITY })

test("TSK-148: a member who already has the tag counts as updated, not as an error", async () => {
  // One carries both tags already, the other neither: both end with both, and nothing is reported.
  const { fake, errorLogs, result } = await withFakeMailchimp(
    { "has@example.com": "subscribed", "new-tag@example.com": "subscribed" },
    () => drain([planned("has@example.com"), planned("new-tag@example.com")]),
    { tagged: { [TAGS[0]]: ["has@example.com"], [TAGS[1]]: ["has@example.com"] } },
  )
  assert.equal(result.errors, 0)
  assert.deepEqual(result.reasons, [])
  assert.equal(result.updatedMembers, 2)
  assert.equal(result.accepted.length, 2)
  assert.deepEqual(errorLogs, [])
  assert.equal(fake.calls.filter((c) => /\/segments\/\d+$/.test(c.url)).length, 2, "both tags were still asked for")
})

test("TSK-148: an unconfirmed member waits for the daily full pass, quietly", async () => {
  const plan = [planned("wait@example.com")]
  const { fake, errorLogs, result } = await withFakeMailchimp({ "wait@example.com": "pending" }, () => drain(plan))
  assert.equal(result.errors, 0)
  assert.equal(result.retryable, 0)
  assert.equal(result.updatedMembers, 0, "no tag was applied, so nothing is claimed")
  assert.deepEqual(errorLogs, [], "an expected answer is not logged as an error")
  assert.equal(fake.statuses["wait@example.com"], "pending", "nobody is confirmed by the push")
  // Remembered, so the next hourly run does not send it; the daily full pass clears the memory and does.
  const remembered = new Set(nextSentSet(plan, new Set(), result.accepted))
  assert.deepEqual(pendingMembers(plan, remembered), [])
  assert.deepEqual(pendingMembers(plan, new Set()), plan)
  // Once the person confirms, that pass applies the tags.
  const later = await withFakeMailchimp({ "wait@example.com": "subscribed" }, () => drain(plan))
  assert.equal(later.result.updatedMembers, 1)
})

test("TSK-148: any other refusal of a tag request is still an error, and a failed request is retried next hour", async () => {
  const reply = (status: number, body: unknown) => (url: string) =>
    /\/segments\/\d+$/.test(url)
      ? { ok: status < 400, status, statusText: "", json: async () => body, text: async () => JSON.stringify(body) }
      : undefined
  const plan = [planned("old@example.com")]
  const other400 = { title: "Invalid Resource", status: 400, errors: [{ field: "members_to_add", message: "Schema describes array, string found instead" }] }
  // The same words with another status are not the answer the fix knows.
  for (const [status, body] of [[400, other400], [500, JSON.parse(NOT_SUBSCRIBED)], [429, {}]] as const) {
    const { errorLogs, result } = await withFakeMailchimp({ "old@example.com": "subscribed" }, () => drain(plan), { answer: reply(status, body) })
    assert.deepEqual(result.reasons.map((r) => r.code), ["request_failed"], String(status))
    assert.equal(result.retryable, 1, String(status))
    assert.deepEqual(result.accepted, [], String(status))
    assert.equal(errorLogs.length, 2, `${status}: one per tag request`)
  }
  // An error Mailchimp lists in a 200, other than "already": reported, and left for the daily full pass, as before.
  const listed = { errors: [{ email_addresses: ["old@example.com"], error: "Something else is wrong" }] }
  const { result } = await withFakeMailchimp({ "old@example.com": "subscribed" }, () => drain(plan), { answer: reply(200, listed) })
  assert.deepEqual(result.reasons.map((r) => [r.code, r.sample]), [["tag_not_applied", "Something else is wrong"]])
  assert.equal(result.updatedMembers, 0)
  assert.equal(result.retryable, 0)
})

test("M2: a failed tag request is retried next run; a member's own status overrides the push's for a new address", async () => {
  const fake = fakeMailchimp({ "old@example.com": "subscribed" })
  const failing = async (url: string, init: { method?: string; body?: string } = {}) =>
    /\/segments\/\d+$/.test(url) ? { ok: false, status: 500, statusText: "x", json: async () => ({}), text: async () => "" } : fake.fetchImpl(url, init)
  const realFetch = globalThis.fetch
  process.env.MAILCHIMP_API_KEY ??= "test-us1"
  globalThis.fetch = failing as unknown as typeof fetch
  try {
    const r = await pushMembersToMailchimp(
      "aud",
      [{ email: "old@example.com" }, { email: "event@example.com", status: "subscribed" }],
      "pending",
      ["brand:434media"],
    )
    assert.deepEqual(r.errors.map((e) => [e.email, e.code]), [["old@example.com", "request_failed"]])
    assert.equal(fake.statuses["event@example.com"], "subscribed")
    assert.equal(fake.statuses["old@example.com"], "subscribed")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("M2: a newsletter sign-up (434 or VemosVamos) is pending; an event registrant's opt-in stays subscribed", () => {
  const base = { created_at: "2026-12-09T00:00:00Z" }
  assert.equal(mailchimpIntentForEmailSignup({ ...base, email: "a@example.com", source: "434Media", _dbSource: "default" }).status, "pending")
  assert.equal(mailchimpIntentForEmailSignup({ ...base, email: "v@example.com", source: "VemosVamos", _dbSource: "vemosvamos" }).status, "pending")
  const reg = { email: "r@example.com", subscribeToFeed: true, tags: [], event: "x" } as unknown as EventRegistration
  assert.equal(mailchimpIntentForEventRegistration(reg).status, "subscribed")
  assert.equal(newMemberStatus("subscribed", "pending"), "pending")
  assert.equal(newMemberStatus("subscribed", "subscribed"), "subscribed")
})

test("M2: the aimsatx email_signups are not pushed; the default and VemosVamos ones are", () => {
  assert.equal(isPushedSignup({ _dbSource: "aimsatx" }), false)
  assert.equal(isPushedSignup({ _dbSource: "default" }), true)
  assert.equal(isPushedSignup({ _dbSource: "vemosvamos" }), true)
  const sync = src("lib/mailchimp-autosync.ts")
  assert.match(sync, /signups\.filter\(isPushedSignup\)\.map\(mailchimpIntentForEmailSignup\)/)
  assert.match(sync, /pushMembersToMailchimp\(audienceId, members, "pending", tags\)/)
  assert.doesNotMatch(sync, /"subscribed", tags\)/)
})

test("M2: the push carries each member's new-member status to Mailchimp", async () => {
  const seen: Array<{ email: string; status?: string }> = []
  const members: PlannedMember[] = [
    { email: "s@example.com", tags: ["t"], status: "pending" },
    { email: "e@example.com", tags: ["t"], status: "subscribed" },
  ]
  await drainPending(
    members,
    async (ms) => {
      seen.push(...ms.map((m) => ({ email: m.email, status: m.status })))
      return { newMembers: ms.length, updatedMembers: 0, errors: [] }
    },
    { deadline: Number.POSITIVE_INFINITY },
  )
  assert.deepEqual(seen, [
    { email: "s@example.com", status: "pending" },
    { email: "e@example.com", status: "subscribed" },
  ])
})

test("M2: a broadcast reaches a sign-up-only contact only once Mailchimp reads them subscribed", () => {
  const map = {
    byEmail: {
      "yes@example.com": { memberships: [{ status: "subscribed" }] },
      "wait@example.com": { memberships: [{ status: "pending" }] },
      "tx@example.com": { memberships: [{ status: "transactional" }] },
    },
    failedAudiences: [],
  }
  const confirmed = mailchimpConfirmed(map)
  assert.equal(doubleOptInConfirmed(["pending"], "yes@example.com", confirmed), true)
  assert.equal(doubleOptInConfirmed(["pending"], "wait@example.com", confirmed), false)
  assert.equal(doubleOptInConfirmed(["pending"], "tx@example.com", confirmed), false)
  assert.equal(doubleOptInConfirmed(["pending"], "absent@example.com", confirmed), false)
  assert.equal(doubleOptInConfirmed(["pending", "subscribed"], "absent@example.com", confirmed), true)
  // The builder's decision lives in the pure half (lib/broadcast-recipients-plan.ts, selectBroadcastRecipients).
  const gather = src("lib/broadcast-recipients-plan.ts")
  assert.match(gather, /doubleOptInConfirmed\(statuses\.get\(r\.email\) \?\? \[\], r\.email, confirmed\)/)
})

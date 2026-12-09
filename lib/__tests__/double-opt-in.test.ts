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
 * Mailchimp is a fake `fetch`; no network.
 * Run: tsx --test lib/__tests__/double-opt-in.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pushMembersToMailchimp } from "../mailchimp-analytics"
import { mailchimpIntentForEmailSignup, mailchimpIntentForEventRegistration } from "../mailchimp-intent"
import { drainPending, isPushedSignup, newMemberStatus, type PlannedMember } from "../mailchimp-push-plan"
import { doubleOptInConfirmed, mailchimpConfirmed } from "../broadcast-recipients-plan"
import type { EventRegistration } from "../firestore-event-registrations"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")

type Call = { url: string; method: string; body: any }

/** A fake Mailchimp: `existing` addresses are members already, with the status given. */
function fakeMailchimp(existing: Record<string, string>) {
  const calls: Call[] = []
  const statuses = { ...existing }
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
          new_members.push({ email_address: e })
        }
      }
      return ok({ new_members, updated_members, errors })
    }
    if (method === "GET" && /\/segments\?/.test(url)) return ok({ segments: [{ id: 11, name: "brand:434media" }] })
    if (method === "POST" && /\/segments$/.test(url)) return ok({ id: 12, name: body.name })
    if (method === "POST" && /\/segments\/\d+$/.test(url)) return ok({ members_added: body.members_to_add, errors: [] })
    return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}), text: async () => "" }
  }
  return { calls, statuses, fetchImpl }
}

async function withFakeMailchimp<T>(existing: Record<string, string>, run: () => Promise<T>) {
  const fake = fakeMailchimp(existing)
  const realFetch = globalThis.fetch
  process.env.MAILCHIMP_API_KEY ??= "test-us1"
  globalThis.fetch = fake.fetchImpl as unknown as typeof fetch
  try {
    return { fake, result: await run() }
  } finally {
    globalThis.fetch = realFetch
  }
}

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
  assert.equal(result.updatedMembers, 2)
  assert.deepEqual(result.errors, [])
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

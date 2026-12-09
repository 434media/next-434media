/**
 * Offline. To do TSK-77: the Alamo Angels consent backfill (lib/broadcast-partner-consent.ts,
 * scripts/backfill-alamo-angels-consent.ts), run through the same recipient decision a real broadcast makes
 * (lib/broadcast-recipients-plan.ts selectBroadcastRecipients).
 *
 * - A member gets the reason, and with it becomes a recipient of the Alamo Angels broadcast.
 * - An unsubscribed, cleaned or suppressed member gets no reason, and is still excluded from the broadcast even if it
 *   carries one (an unsubscribe after the backfill wins).
 * - A non-member is untouched.
 *
 * Run: tsx --test lib/__tests__/broadcast-partner-consent.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  ALAMO_ANGELS_CONSENT,
  consentBackfillPatch,
  countActions,
  planConsentBackfill,
} from "../broadcast-partner-consent"
import { selectBroadcastRecipients, type SubscriberMapForOptOuts } from "../broadcast-recipients-plan"
import { BROADCAST_AUDIENCES } from "../broadcast-audiences"
import type { PartnerListMember } from "../firestore-partner-list-members"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")

const REASON = "Alamo Angels paying member (membership agreement)"
const ACTOR = "admin@example.com"
const AT = "2026-12-10T15:00:00.000Z"
const ALAMO = BROADCAST_AUDIENCES.filter((a) => a.id === "alamo-angels")

const member = (id: string, email: string, extra: Partial<PartnerListMember> = {}): PartnerListMember => ({
  id,
  email,
  fullName: email,
  partnerSlug: "alamo-angels",
  partnerName: "Alamo Angels",
  importedAt: "2026-10-01T00:00:00.000Z",
  tags: ["source:partner", "partner:alamo-angels"],
  ...extra,
})

/** A complete Mailchimp map: the given statuses, every audience read. */
const mcMap = (statuses: Record<string, string> = {}): SubscriberMapForOptOuts => ({
  byEmail: Object.fromEntries(Object.entries(statuses).map(([e, status]) => [e, { memberships: [{ status }] }])),
  failedAudiences: [],
})

const optOuts = (statuses: Record<string, string>) =>
  new Set(Object.entries(statuses).filter(([, s]) => s === "unsubscribed" || s === "cleaned").map(([e]) => e))

/** The backfill as the script runs it: plan, then the patch on each "record" row. */
function backfill(members: PartnerListMember[], statuses: Record<string, string>, suppressed: Set<string>) {
  const rows = planConsentBackfill(members, {
    partnerSlug: ALAMO_ANGELS_CONSENT.partnerSlug,
    consentSource: ALAMO_ANGELS_CONSENT.consentSource,
    optedOut: optOuts(statuses),
    suppressed,
  })
  const patch = consentBackfillPatch(ALAMO_ANGELS_CONSENT.consentSource, ACTOR, AT)
  const after = members.map((m) => (rows.find((r) => r.id === m.id)?.action === "record" ? { ...m, ...patch } : m))
  return { rows, after }
}

test("the reason is the founder-approved wording, for the alamo-angels slug the broadcast selector matches", () => {
  assert.equal(ALAMO_ANGELS_CONSENT.consentSource, REASON)
  assert.equal(ALAMO_ANGELS_CONSENT.partnerSlug, "alamo-angels")
  assert.equal(ALAMO.length, 1)
  assert.equal(ALAMO[0].match(["partner:alamo-angels"]), true)
})

test("a member gets the reason, who and when, and becomes an Alamo Angels broadcast recipient", () => {
  const before = [member("m1", "Member@Example.com", { firstName: "Ana" })]
  const sources = { intents: [], mcMap: mcMap(), suppressed: new Set<string>() }

  const without = selectBroadcastRecipients(ALAMO, { ...sources, members: before })
  assert.deepEqual(without.recipients, [], "without a consent source the member is not a recipient (M3)")
  assert.equal(without.excludedNoConsent, 1)

  const { rows, after } = backfill(before, {}, new Set())
  assert.deepEqual(rows, [{ id: "m1", action: "record" }])
  assert.equal(after[0].consentSource, REASON)
  assert.equal(after[0].consentBy, ACTOR)
  assert.equal(after[0].consentAt, AT)

  const withConsent = selectBroadcastRecipients(ALAMO, { ...sources, members: after })
  assert.deepEqual(withConsent.recipients, [{ email: "member@example.com", firstName: "Ana", audiences: ["alamo-angels"] }])
  assert.equal(withConsent.excludedNoConsent, 0)
  assert.deepEqual(withConsent.perAudience, { "alamo-angels": 1 })
})

test("an unsubscribed, cleaned or suppressed member gets no reason, and is excluded from the broadcast even with one", () => {
  const statuses = { "unsub@example.com": "unsubscribed", "bounced@example.com": "cleaned", "ok@example.com": "subscribed" }
  const suppressed = new Set(["suppressed@example.com"])
  const members = [
    member("u", "unsub@example.com"),
    member("c", "Bounced@example.com"),
    member("s", "suppressed@example.com"),
    member("ok", "ok@example.com"),
  ]

  const { rows, after } = backfill(members, statuses, suppressed)
  assert.deepEqual(rows, [
    { id: "u", action: "skip-mailchimp-opt-out" },
    { id: "c", action: "skip-mailchimp-opt-out" },
    { id: "s", action: "skip-suppressed" },
    { id: "ok", action: "record" },
  ])
  assert.deepEqual(after.filter((m) => m.consentSource).map((m) => m.id), ["ok"])

  // Even when each carries the reason (an unsubscribe or a bounce after the backfill), the broadcast leaves them out.
  const allConsented = members.map((m) => ({ ...m, ...consentBackfillPatch(REASON, ACTOR, AT) }))
  const picked = selectBroadcastRecipients(ALAMO, { intents: [], members: allConsented, mcMap: mcMap(statuses), suppressed })
  assert.deepEqual(picked.recipients.map((r) => r.email), ["ok@example.com"])
  assert.equal(picked.excludedUnsubscribed, 2)
  assert.equal(picked.excludedSuppressed, 1)

  // And an incomplete Mailchimp map refuses the broadcast rather than skipping the check.
  assert.throws(() => selectBroadcastRecipients(ALAMO, { intents: [], members: allConsented, mcMap: { byEmail: {}, failedAudiences: ["aud"] }, suppressed }), /aud/)
})

test("a non-member is untouched: another partner's member, a blank address, and no other audience changes", () => {
  const other = member("t1", "techweek@example.com", { partnerSlug: "sa-tech-week", partnerName: "SA Tech Week", tags: ["partner:sa-tech-week"] })
  const blank = member("b1", "")
  const angel = member("a1", "angel@example.com")
  const { rows, after } = backfill([other, blank, angel], {}, new Set())
  assert.deepEqual(rows, [
    { id: "t1", action: "skip-other-partner" },
    { id: "b1", action: "skip-no-email" },
    { id: "a1", action: "record" },
  ])
  assert.deepEqual(after[0], other, "the other partner's member is returned exactly as it was")
  assert.deepEqual(after[1], blank)

  // The other partner's member stays out of every broadcast: no consent, and no selector for its partner.
  const picked = selectBroadcastRecipients(BROADCAST_AUDIENCES, { intents: [], members: after, mcMap: mcMap(), suppressed: new Set() })
  assert.deepEqual(picked.recipients.map((r) => r.email), ["angel@example.com"])
})

test("idempotent: a second run records nothing, and a consent source already recorded is never overwritten", () => {
  const members = [member("a", "a@example.com"), member("b", "b@example.com", { consentSource: "Alamo Angels opt-in form, 2026-06", consentBy: "x@example.com" })]
  const first = backfill(members, {}, new Set())
  assert.deepEqual(countActions(first.rows).record, 1)
  assert.equal(first.after[1].consentSource, "Alamo Angels opt-in form, 2026-06")
  const second = backfill(first.after, {}, new Set())
  assert.deepEqual(second.rows, [
    { id: "a", action: "already-recorded" },
    { id: "b", action: "other-source-kept" },
  ])
  assert.equal(countActions(second.rows).record, 0)
  assert.deepEqual(second.after, first.after)
})

test("the patch needs an actor address and a reason", () => {
  assert.deepEqual(consentBackfillPatch(` ${REASON} `, " Admin@Example.com ", AT), { consentSource: REASON, consentBy: ACTOR, consentAt: AT, updatedAt: AT })
  assert.throws(() => consentBackfillPatch(REASON, "", AT), /email address/)
  assert.throws(() => consentBackfillPatch("  ", ACTOR, AT), /blank/)
})

test("the backfill writes exactly the fields the deployed reader reads", () => {
  const reader = src("lib/firestore-partner-list-members.ts")
  assert.match(reader, /consentSource: typeof data\.consentSource === "string" && data\.consentSource \? data\.consentSource : undefined/)
  assert.match(reader, /consentBy: typeof data\.consentBy === "string" && data\.consentBy \? data\.consentBy : undefined/)
  assert.match(reader, /consentAt: data\.consentAt \? toISOString\(data\.consentAt\) : undefined/)
  const plan = src("lib/broadcast-recipients-plan.ts")
  assert.match(plan, /if \(!m\.consentSource \|\| !m\.consentSource\.trim\(\)\)/)
})

test("the script: production only on --production, dry run unless --apply, a full-admin actor, a transactional re-check", () => {
  const s = src("scripts/backfill-alamo-angels-consent.ts")
  assert.match(s, /if \(process\.env\.FIRESTORE_EMULATOR_HOST\)/)
  assert.match(s, /if \(!PRODUCTION\) throw new Error/)
  assert.match(s, /if \(APPLY && !actor\) throw new Error/)
  assert.match(s, /if \(APPLY\) await assertFullAdmin\(actor, db\)/)
  assert.match(s, /SEND_CAPABLE_ROLES\.includes\(decision\.role\)/)
  // The only write is the transactional update, after the dry-run return.
  const dryReturn = s.indexOf("if (!APPLY) {")
  const write = s.indexOf("tx.update(ref, patch)")
  assert.ok(dryReturn > 0 && write > dryReturn, "nothing is written before the dry run returns")
  assert.equal(s.match(/\.update\(|\.set\(|\.add\(|\.delete\(/g)?.length, 1, "one write in the script")
  assert.match(s, /if \(hasConsentSource\(d\.consentSource\)\) return "already has a consent source"/)
  // Members come only from the alamo-angels roster; opt-outs fail closed.
  assert.match(s, /listPartnerListMembers\(\{ partnerSlug, limit: READ_LIMIT \}\)/)
  assert.match(s, /mailchimpOptOuts\(mcMap\)/)
  assert.doesNotMatch(s, /\.catch\(\(\) =>/)
})

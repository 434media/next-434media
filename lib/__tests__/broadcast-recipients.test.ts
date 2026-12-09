/**
 * Offline. Who a broadcast may reach (lib/broadcast-recipients-plan.ts):
 *
 * - Review 2026-12-09 (the broadcast fail-open): an unreadable or incomplete Mailchimp subscriber map refuses the
 *   broadcast. It never skips the unsubscribed and cleaned check.
 * - Review 2026-12-09, M3 (outbound-compliance §5): a partner-list member is a recipient only with a recorded consent
 *   source, which only a full admin can set.
 *
 * Run: tsx --test lib/__tests__/broadcast-recipients.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { mailchimpOptOuts, partnerMemberIntents } from "../broadcast-recipients-plan"
import type { PartnerListMember } from "../firestore-partner-list-members"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")

const member = (email: string, extra: Partial<PartnerListMember> = {}): PartnerListMember => ({
  email,
  fullName: email,
  partnerSlug: "alamo-angels",
  partnerName: "Alamo Angels",
  importedAt: "2026-10-01T00:00:00.000Z",
  tags: ["source:partner", "partner:alamo-angels"],
  ...extra,
})

test("M3: a partner member without a consent source is never a recipient", () => {
  const { intents, withoutConsent } = partnerMemberIntents([
    member("no-consent@example.com"),
    member("blank@example.com", { consentSource: "   " }),
    member("Yes@Example.com", { consentSource: "Alamo Angels opt-in form", consentBy: "admin@example.com" }),
    member(""),
  ])
  assert.deepEqual(intents.map((i) => i.email), ["yes@example.com"])
  assert.deepEqual(intents[0].tags, ["partner:alamo-angels"])
  assert.equal(withoutConsent, 2)
})

test("fail-open: an unreadable or incomplete Mailchimp map throws; a complete one lists every opt-out", () => {
  assert.throws(() => mailchimpOptOuts(null), /could not be read/)
  assert.throws(() => mailchimpOptOuts(undefined), /could not be read/)
  assert.throws(() => mailchimpOptOuts({ byEmail: {} }), /every audience/)
  assert.throws(() => mailchimpOptOuts({ byEmail: {}, failedAudiences: ["aud1"] }), /aud1/)
  const out = mailchimpOptOuts({
    byEmail: {
      "Gone@example.com": { memberships: [{ status: "subscribed" }, { status: "unsubscribed" }] },
      "bounced@example.com": { memberships: [{ status: "cleaned" }] },
      "ok@example.com": { memberships: [{ status: "subscribed" }] },
      "pending@example.com": { memberships: [{ status: "pending" }] },
    },
    failedAudiences: [],
  })
  assert.deepEqual([...out].sort(), ["bounced@example.com", "gone@example.com"])
})

test("fail-open: the recipient builder reads Mailchimp and suppression with no catch, through the pure checks", () => {
  const r = src("lib/broadcast-recipients.ts")
  assert.doesNotMatch(r, /getMailchimpSubscriberMap\(\)\s*\.catch\(/)
  assert.doesNotMatch(r, /getSuppressedEmails\(\)\s*\.catch\(/)
  assert.doesNotMatch(r, /status: "subscribed"/, "partner members are not hard-coded subscribed here")
  // The builder hands every read, unfiltered, to the one pure decision (TSK-77), which runs the checks.
  assert.match(r, /selectBroadcastRecipients\(selectors, \{[\s\S]*members,\s*mcMap,\s*suppressed,\s*\}\)/)
  const plan = src("lib/broadcast-recipients-plan.ts")
  assert.match(plan, /mailchimpOptOuts\(src\.mcMap\)/)
  assert.match(plan, /partnerMemberIntents\(src\.members\)/)
  assert.match(plan, /if \(src\.suppressed\.has\(r\.email\)\)/)
  const map = src("lib/mailchimp-analytics.ts")
  assert.match(map, /failedAudiences\.push\(audienceId\)/)
  assert.match(map, /data\.total_items > \(data\.members \?\? \[\]\)\.length/)
})

test("M3: only the full-admin single-row POST records consent; the PATCH and the bulk import cannot", () => {
  const post = src("app/api/admin/audiences/partner-list-members/route.ts")
  const postBody = post.slice(post.indexOf("export async function POST"))
  assert.match(postBody, /await requireFullAdmin\(\)/)
  assert.match(postBody, /consent: \{ source: consentSource, by: auth\.session\.email \}/)
  const patch = src("app/api/admin/audiences/partner-list-members/[id]/route.ts")
  assert.doesNotMatch(patch, /consent/i)
  const bulk = src("app/api/admin/leads/import-partner-list/route.ts")
  assert.doesNotMatch(bulk, /consent/i)
})

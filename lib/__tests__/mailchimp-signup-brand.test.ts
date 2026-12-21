/**
 * Offline. A sign-up carries its own brand's tag: VemosVamos (founder ruling, 2026-12-09), and Digital Canvas (The Feed),
 * AMPD Project, Salute to Troops and MilCityUSA (founder, 2026-12-21, TSK-148: "add brands").
 *
 * VemosVamos sign-ups store `source: "VemosVamos"` in both places they live: the public route
 * (app/api/public/email-signup) accepts that value and saves it as given in the default database's `email_signups`, and
 * the vemosvamos named database's `newsletter_signups` are normalized to it at read time
 * (lib/firestore-email-signups.ts). `SIGNUP_SOURCE_TO_BRAND` (lib/mailchimp-intent.ts) had no entry for it, so the
 * hourly push and broadcasts tagged those people `brand:434media`. The tag comes from the taxonomy
 * (lib/mailchimp-tags.ts, `brandTag`); no tag string is written here. The other four fell back the same way.
 *
 * Run: tsx --test lib/__tests__/mailchimp-signup-brand.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { mailchimpIntentForEmailSignup } from "../mailchimp-intent"
import { BRANDS, brandTag, isCanonicalTag, sourceTag, tagsForSource, type Brand } from "../mailchimp-tags"
import { BROADCAST_AUDIENCES } from "../broadcast-audiences"
import { selectBroadcastRecipients } from "../broadcast-recipients-plan"
import { confirmedWelcomeBrands } from "../mailchimp-webhook"
import { fingerprint, pendingMembers, type PlannedMember } from "../mailchimp-push-plan"
import type { FirestoreEmailSignup } from "../firestore-email-signups"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")
const AT = "2026-12-09T15:00:00.000Z"

test("both stores write the source string \"VemosVamos\", and the taxonomy has a VemosVamos brand", () => {
  assert.match(src("app/api/public/email-signup/route.ts"), /const VALID_SOURCES = \[[^\]]*"VemosVamos",/)
  assert.match(src("lib/firestore-email-signups.ts"), /collection\("newsletter_signups"\)[\s\S]*?source: "VemosVamos",/)
  assert.ok((BRANDS as readonly string[]).includes("vemosvamos"))
  assert.ok(isCanonicalTag(brandTag("vemosvamos")))
})

test("a VemosVamos sign-up is tagged brand:vemosvamos, never brand:434media, from either store", () => {
  const signups: FirestoreEmailSignup[] = [
    { id: "vemosvamos:abc", email: "v@example.com", source: "VemosVamos", created_at: AT, _dbSource: "vemosvamos" },
    { id: "def", email: "w@example.com", source: "VemosVamos", created_at: AT, _dbSource: "default" },
  ]
  for (const s of signups) {
    const intent = mailchimpIntentForEmailSignup(s)
    assert.equal(intent.include, true, s._dbSource)
    assert.ok(intent.tags.includes(brandTag("vemosvamos")), `${s._dbSource}: ${intent.tags.join(", ")}`)
    assert.ok(!intent.tags.includes(brandTag("434media")), `${s._dbSource}: tagged as 434 Media`)
    for (const t of intent.tags) assert.ok(isCanonicalTag(t), `${t} is not in the taxonomy`)
  }
})

test("a 434 Media sign-up, and an unknown source, keep brand:434media", () => {
  for (const source of ["434Media", "SomethingNew"]) {
    const intent = mailchimpIntentForEmailSignup({ email: "a@example.com", source, created_at: AT, _dbSource: "default" })
    assert.ok(intent.tags.includes(brandTag("434media")), source)
  }
})

// ── TSK-148: the other brands the public sign-up API accepts ──

/** The sources as app/api/public/email-signup accepts them, and the brand each one is. */
const OWN_BRAND: ReadonlyArray<[source: string, brand: Brand]> = [
  ["DigitalCanvas", "digitalcanvas"],
  ["AMPD", "ampd"],
  ["Salute", "salute"],
  ["MilCity", "milcity"],
]
const signup = (source: string, email = "a@example.com"): FirestoreEmailSignup => ({ email, source, created_at: AT, _dbSource: "default" })

for (const [source, brand] of OWN_BRAND) {
  test(`TSK-148: a sign-up from ${source} is tagged with its own brand, never 434 Media's`, () => {
    const intent = mailchimpIntentForEmailSignup(signup(source))
    assert.deepEqual([...intent.tags].sort(), [brandTag(brand), sourceTag("newsletter")].sort())
    for (const t of intent.tags) assert.ok(isCanonicalTag(t), `${t} is not in the taxonomy`)
    // Still a double opt-in sign-up: only the brand changed.
    assert.equal(intent.include, true)
    assert.equal(intent.status, "pending")
  })
}

test("TSK-148: every source the public sign-up API accepts has its own brand; only 434Media is 434 Media", () => {
  const list = /const VALID_SOURCES = \[([\s\S]*?)\]/.exec(src("app/api/public/email-signup/route.ts"))![1]
  const accepted = [...list.replace(/\/\/[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((m) => m[1])
  for (const [source] of OWN_BRAND) assert.ok(accepted.includes(source), `${source} is no longer accepted`)
  const fallsBack = accepted.filter((s) => mailchimpIntentForEmailSignup(signup(s)).tags.includes(brandTag("434media")))
  assert.deepEqual(fallsBack, ["434Media"])
})

test("TSK-148: the new tags change nobody's email: no broadcast audience and no welcome reads them", () => {
  const intents = OWN_BRAND.map(([source], i) => mailchimpIntentForEmailSignup(signup(source, `p${i}@example.com`)))
  const before = intents.map((i) => ({ ...i, tags: tagsForSource("email_signups", { brand: "434media" }) }))
  // Everyone confirmed and nobody opted out, so only the tags can decide who is in an audience.
  const mcMap = { byEmail: Object.fromEntries(intents.map((i) => [i.email, { memberships: [{ status: "subscribed" }] }])), failedAudiences: [] }
  const select = (list: typeof intents) => selectBroadcastRecipients(BROADCAST_AUDIENCES, { intents: list, members: [], mcMap, suppressed: new Set() })
  assert.deepEqual(select(intents), select(before))
  assert.deepEqual(select(intents).recipients, [])
  const tags = OWN_BRAND.map(([, brand], id) => ({ id, name: brandTag(brand) }))
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags }), [])
})

test("TSK-148: someone already pushed as 434 Media is sent again by the next hourly run, with the new tag", () => {
  const member = (tags: string[]): PlannedMember => ({ email: "feed@example.com", tags, status: "pending" })
  const now = member(mailchimpIntentForEmailSignup(signup("DigitalCanvas", "feed@example.com")).tags)
  const remembered = new Set([fingerprint(member(tagsForSource("email_signups", { brand: "434media" })))])
  // The push only adds tags (double-opt-in.test.ts: members_to_add is the only field sent), so the old one stays on.
  assert.deepEqual(pendingMembers([now], remembered), [now])
})

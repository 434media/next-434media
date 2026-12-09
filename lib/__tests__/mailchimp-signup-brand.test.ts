/**
 * Offline. A VemosVamos sign-up carries its own brand tag (founder ruling, 2026-12-09).
 *
 * VemosVamos sign-ups store `source: "VemosVamos"` in both places they live: the public route
 * (app/api/public/email-signup) accepts that value and saves it as given in the default database's `email_signups`, and
 * the vemosvamos named database's `newsletter_signups` are normalized to it at read time
 * (lib/firestore-email-signups.ts). `SIGNUP_SOURCE_TO_BRAND` (lib/mailchimp-intent.ts) had no entry for it, so the
 * hourly push and broadcasts tagged those people `brand:434media`. The tag comes from the taxonomy
 * (lib/mailchimp-tags.ts, `brandTag`); no tag string is written here.
 *
 * Run: tsx --test lib/__tests__/mailchimp-signup-brand.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { mailchimpIntentForEmailSignup } from "../mailchimp-intent"
import { BRANDS, brandTag, isCanonicalTag } from "../mailchimp-tags"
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

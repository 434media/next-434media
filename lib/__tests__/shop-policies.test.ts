/**
 * Offline. /refund-policy and /shipping-policy show Shopify's own policy text (lib/shop-policies.ts), and Google's
 * store review looks for them. A policy with text renders non-empty and sanitized; an empty one is a 404, never
 * placeholder text. Both pages exist, render through PolicyPage, and are linked from the footer, the product page and
 * the sitemap.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { POLICY_PAGES, policyContent } from "../shop-policy-content"

const ROOT = path.resolve(__dirname, "../..")
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8")

test("a policy with text renders non-empty, sanitized", () => {
  const out = policyContent({
    title: "Refund policy",
    body: '<p>Returns within 30 days.</p><script>alert(1)</script><p onclick="x()">Contact us.</p>',
  })
  assert.ok(out)
  assert.equal(out.title, "Refund policy")
  assert.match(out.html, /Returns within 30 days\./)
  assert.match(out.html, /Contact us\./)
  assert.doesNotMatch(out.html, /<script|onclick/)
})

test("an empty policy renders nothing, so the page 404s rather than inventing text", () => {
  assert.equal(policyContent(null), null)
  assert.equal(policyContent({ title: "Shipping policy", body: "" }), null)
  assert.equal(policyContent({ title: "Shipping policy", body: "<p> &nbsp; </p>" }), null)
  assert.equal(policyContent({ title: "Shipping policy", body: "<script>x</script>" }), null)
})

test("both pages exist, render the Shopify policy, and are linked and listed", () => {
  const footer = read("components/Footer.tsx")
  const product = read("components/shopify/product/product-description.tsx")
  const links = read("components/shop/PolicyLinks.tsx")
  const sitemap = read("app/sitemap.ts")
  assert.match(read("components/shop/PolicyPage.tsx"), /if \(!policy\) notFound\(\)/)
  for (const [kind, { path: p }] of Object.entries(POLICY_PAGES)) {
    const file = `app/(site)${p}/page.tsx`
    assert.ok(existsSync(path.join(ROOT, file)), `${file} is missing`)
    assert.match(read(file), new RegExp(`<PolicyPage kind="${kind}" />`), file)
    assert.ok(footer.includes(`href: "${p}"`), `footer does not link ${p}`)
    assert.ok(links.includes(`href="${p}"`), `product page links do not include ${p}`)
    assert.ok(sitemap.includes("`${baseUrl}" + p + "`"), `sitemap does not list ${p}`)
  }
  assert.equal((product.match(/<PolicyLinks /g) ?? []).length, 2, "policy links under both Add to cart buttons")
})

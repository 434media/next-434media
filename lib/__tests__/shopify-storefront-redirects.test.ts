/**
 * Offline. The headless Shopify theme sends every storefront page here with the path and query unchanged, and Google
 * Merchant Center follows that chain from the product links it is given (lib/shopify-storefront-redirects.ts). Each
 * storefront path must land on a page this site has, and a Shopify `?variant=<id>` must become the site's own option
 * selection. Matching uses path-to-regexp, the matcher Next.js compiles redirect sources with.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import path from "node:path"
import { SHOPIFY_STOREFRONT_REDIRECTS, variantSelectionQuery } from "../shopify-storefront-redirects"

// Next.js ships the matcher untyped.
type Match = <P extends object>(pattern: string, opts: { decode: (s: string) => string }) => (p: string) => false | { params: P }
const { match } = require("next/dist/compiled/path-to-regexp") as { match: Match }

const ROOT = path.resolve(__dirname, "../..")

/** The destination the first matching rule gives, as Next.js applies redirects in order; null when none matches. */
function resolve(pathname: string): string | null {
  for (const r of SHOPIFY_STOREFRONT_REDIRECTS) {
    const m = match<Record<string, string>>(r.source, { decode: decodeURIComponent })(pathname)
    if (m) return r.destination.replace(/:(\w+)/g, (_, k: string) => m.params[k])
  }
  return null
}

test("storefront product and collection paths land on the site's own pages", () => {
  const cases: [string, string][] = [
    ["/products/txmx-boxing-founders-tee", "/product/txmx-boxing-founders-tee"],
    ["/collections/txmx/products/txmx-boxing-founders-tee", "/product/txmx-boxing-founders-tee"],
    ["/products", "/shop"],
    ["/collections", "/shop"],
    ["/collections/all", "/shop"],
    ["/collections/txmx", "/search/txmx"],
    ["/cart", "/shop"],
    ["/policies/privacy-policy", "/privacy-policy"],
    ["/policies/refund-policy", "/refund-policy"],
    ["/policies/shipping-policy", "/shipping-policy"],
  ]
  for (const [from, to] of cases) assert.equal(resolve(from), to, from)
})

test("the site's own shop paths are not redirected", () => {
  for (const p of ["/product/txmx-boxing-founders-tee", "/shop", "/search", "/search/txmx", "/privacy-policy", "/refund-policy", "/shipping-policy"]) {
    assert.equal(resolve(p), null, p)
  }
})

test("every redirect is permanent and lands on a route this app has", () => {
  const routeFor: Record<string, string> = {
    "/product/:handle": "app/(shop)/product/[handle]/page.tsx",
    "/shop": "app/(shop)/shop/page.tsx",
    "/search/:collection": "app/(shop)/search/[collection]/page.tsx",
    "/privacy-policy": "app/(site)/privacy-policy/page.tsx",
    "/refund-policy": "app/(site)/refund-policy/page.tsx",
    "/shipping-policy": "app/(site)/shipping-policy/page.tsx",
  }
  for (const r of SHOPIFY_STOREFRONT_REDIRECTS) {
    assert.equal(r.permanent, true, r.source)
    const file = routeFor[r.destination]
    assert.ok(file, `no known route for ${r.destination}`)
    assert.ok(existsSync(path.join(ROOT, file)), `${file} is missing`)
  }
})

const VARIANTS = [
  { id: "gid://shopify/ProductVariant/1001", selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "M" }] },
  { id: "gid://shopify/ProductVariant/1002", selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "2XL" }] },
]

test("a Shopify variant id becomes the site's option selection, other parameters kept", () => {
  assert.equal(variantSelectionQuery(VARIANTS, { variant: "1001" }), "color=Black&size=M")
  assert.equal(variantSelectionQuery(VARIANTS, { variant: "1002", utm_source: "google" }), "utm_source=google&color=Black&size=2XL")
  // An option already in the link is overridden by the variant's own value.
  assert.equal(variantSelectionQuery(VARIANTS, { variant: "1001", size: "S" }), "size=M&color=Black")
  assert.equal(variantSelectionQuery(VARIANTS, { variant: ["1002", "1001"] }), "color=Black&size=2XL")
})

test("no variant, an unknown one or a malformed one leaves the page as it is", () => {
  assert.equal(variantSelectionQuery(VARIANTS, {}), null)
  assert.equal(variantSelectionQuery(VARIANTS, { color: "Black" }), null)
  assert.equal(variantSelectionQuery(VARIANTS, { variant: "9999" }), null)
  assert.equal(variantSelectionQuery(VARIANTS, { variant: "" }), null)
  assert.equal(variantSelectionQuery(VARIANTS, { variant: "gid://shopify/ProductVariant/1001" }), null)
  assert.equal(variantSelectionQuery(VARIANTS, { variant: "1001/../x" }), null)
})

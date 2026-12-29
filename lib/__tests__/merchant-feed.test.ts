/**
 * Offline. The Merchant Center supplemental feed (lib/shopify/merchant-feed.ts) gives each Shopify variant a link on
 * this site. Every link must land on the product page itself: no redirect in next.config.ts may catch it, its path
 * must match the product route, and its `?variant=` must become that variant's option selection. Matching uses
 * path-to-regexp, the matcher Next.js compiles redirect sources with.
 */
import { mock, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import path from "node:path"
import nextConfig from "../../next.config"
import { LISTING_PARAMS, MERCHANT_OFFER_ID_PREFIX, SITE_ORIGIN, merchantFeedRows, merchantFeedTsv, numericShopifyId } from "../shopify/merchant-feed"
import { variantSelectionQuery } from "../shopify-storefront-redirects"

// Next.js ships the matcher untyped.
type Match = <P extends object>(pattern: string, opts: { decode: (s: string) => string }) => (p: string) => false | { params: P }
const { match } = require("next/dist/compiled/path-to-regexp") as { match: Match }

const ROOT = path.resolve(__dirname, "../..")

const PRODUCTS = [
  {
    id: "gid://shopify/Product/9001",
    handle: "txmx-boxing-founders-tee",
    variants: [
      { id: "gid://shopify/ProductVariant/1001", selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "M" }] },
      { id: "gid://shopify/ProductVariant/1002", selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "2XL" }] },
    ],
  },
  { id: "gid://shopify/Product/9002", handle: "one-size-cap", variants: [{ id: "gid://shopify/ProductVariant/2001", selectedOptions: [{ name: "Title", value: "Default Title" }] }] },
]

test("one row per variant, the Shopify app's id and a link on the site", () => {
  assert.deepEqual(merchantFeedRows(PRODUCTS), [
    { id: `${MERCHANT_OFFER_ID_PREFIX}9001_1001`, link: `${SITE_ORIGIN}/product/txmx-boxing-founders-tee?variant=1001&${LISTING_PARAMS}`, weight: "" },
    { id: `${MERCHANT_OFFER_ID_PREFIX}9001_1002`, link: `${SITE_ORIGIN}/product/txmx-boxing-founders-tee?variant=1002&${LISTING_PARAMS}`, weight: "" },
    { id: `${MERCHANT_OFFER_ID_PREFIX}9002_2001`, link: `${SITE_ORIGIN}/product/one-size-cap?variant=2001&${LISTING_PARAMS}`, weight: "" },
  ])
  assert.equal(MERCHANT_OFFER_ID_PREFIX.startsWith("shopify_"), true)
  assert.equal(SITE_ORIGIN, "https://www.434media.com")
  // The Shopify app's own listing parameters, exactly as it submits them after ?variant=.
  assert.equal(
    LISTING_PARAMS,
    "country=US&currency=USD&utm_medium=product_sync&utm_source=google&utm_content=sag_organic&utm_campaign=sag_organic",
  )
})

test("an unreadable id or handle is skipped, not guessed", () => {
  assert.equal(numericShopifyId("gid://shopify/ProductVariant/1001", "ProductVariant"), "1001")
  assert.equal(numericShopifyId("gid://shopify/Product/1001", "ProductVariant"), null)
  assert.equal(numericShopifyId("1001", "Product"), null)
  const rows = merchantFeedRows([
    { id: "not-a-gid", handle: "a", variants: [{ id: "gid://shopify/ProductVariant/1" }] },
    { id: "gid://shopify/Product/2", handle: "Bad Handle/..", variants: [{ id: "gid://shopify/ProductVariant/2" }] },
    { id: "gid://shopify/Product/3", handle: "ok", variants: [{ id: "x" }, { id: "gid://shopify/ProductVariant/3" }] },
  ])
  assert.deepEqual(rows.map((r) => r.id), [`${MERCHANT_OFFER_ID_PREFIX}3_3`])
})

test("each variant's weight goes with it, so Google can price its shipping; a weight Shopify does not have is left blank", () => {
  const variant = (n: number, weight?: number | null, weightUnit?: string) => ({ id: `gid://shopify/ProductVariant/${n}`, weight, weightUnit })
  const rows = merchantFeedRows([
    {
      id: "gid://shopify/Product/9",
      handle: "tee",
      variants: [variant(1, 0.22, "POUNDS"), variant(2, 100, "GRAMS"), variant(3, 3.5, "OUNCES"), variant(4, 0.1, "KILOGRAMS"), variant(5, 0, "POUNDS"), variant(6, null), variant(7, 1, "STONE")],
    },
  ])
  assert.deepEqual(rows.map((r) => r.weight), ["0.22 lb", "100 g", "3.5 oz", "0.1 kg", "", "", ""])
  assert.match(merchantFeedTsv(rows).split("\n")[1], /\t0\.22 lb$/)
})

test("the feed asks Shopify for the weight: what Shopify sends back reaches the feed", async () => {
  // lib/shopify reads these when it loads, so they are set before the import. Placeholders only; fetch is stubbed.
  process.env.SHOPIFY_STORE_DOMAIN = "test-store.example"
  process.env.SHOPIFY_STOREFRONT_ACCESS_TOKEN = "test-token"
  const stored: Record<string, unknown> = { id: "gid://shopify/ProductVariant/1001", title: "Black / M", weight: 0.22, weightUnit: "POUNDS" }
  mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    // Like Shopify, the stand-in answers only the fields the request names.
    const asked = /variants\(first: \d+\) \{([\s\S]*?)\n {10}\}/.exec(JSON.parse(String(init.body)).query)?.[1] ?? ""
    const node = Object.fromEntries(Object.entries(stored).filter(([field]) => new RegExp(`\\b${field}\\b`).test(asked)))
    const product = { id: "gid://shopify/Product/9001", handle: "tee", title: "Tee", tags: [], images: { edges: [] }, variants: { edges: [{ node }] } }
    return Response.json({ data: { products: { edges: [{ node: product }] } } })
  })
  try {
    const { getProducts } = await import("../shopify")
    const [header, row] = merchantFeedTsv(merchantFeedRows(await getProducts({}))).split("\n")
    assert.equal(header, "id\tlink\tshipping_weight")
    assert.match(row, /^shopify_US_9001_1001\thttps:.*\t0\.22 lb$/)
  } finally {
    mock.restoreAll()
  }
})

test("the feed is tab-separated with an id, link and shipping_weight header", () => {
  const tsv = merchantFeedTsv(merchantFeedRows(PRODUCTS))
  const lines = tsv.replace(/\n$/, "").split("\n")
  assert.equal(lines[0], "id\tlink\tshipping_weight")
  assert.equal(lines.length, 4)
  for (const line of lines) assert.equal(line.split("\t").length, 3, line)
})

test("every link lands on the product page: no redirect catches it and the variant becomes its selection", async () => {
  const redirects = (await nextConfig.redirects!()) as { source: string }[]
  assert.ok(redirects.length > 0, "next.config.ts redirects() returned nothing")
  const productRoute = match<{ handle: string }>("/product/:handle", { decode: decodeURIComponent })
  assert.ok(existsSync(path.join(ROOT, "app/(shop)/product/[handle]/page.tsx")), "product page route is missing")

  for (const product of PRODUCTS) {
    for (const row of merchantFeedRows([product])) {
      const url = new URL(row.link)
      assert.equal(url.origin, SITE_ORIGIN, row.link)
      for (const r of redirects) {
        assert.equal(match(r.source, { decode: decodeURIComponent })(url.pathname), false, `${row.link} is caught by ${r.source}`)
      }
      const m = productRoute(url.pathname)
      assert.ok(m && m.params.handle === product.handle, `${row.link} does not match /product/:handle`)

      const variantId = url.searchParams.get("variant")!
      const variant = product.variants.find((v) => v.id.endsWith(`/${variantId}`))!
      // The page lands on the variant's options with the listing's tracking parameters kept.
      const expected = new URLSearchParams(LISTING_PARAMS)
      for (const o of variant.selectedOptions) expected.set(o.name.toLowerCase(), o.value)
      assert.equal(variantSelectionQuery(product.variants, Object.fromEntries(url.searchParams)), expected.toString(), row.link)
      assert.equal(new URLSearchParams(url.search).get("utm_source"), "google", row.link)
    }
  }
})

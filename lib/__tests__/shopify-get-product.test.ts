/**
 * Offline. getProduct (lib/shopify/index.ts) backs the product page and its metadata. A handle the Storefront channel
 * does not carry comes back from Shopify as `product: null`: the page renders a 404, and nothing is logged as an error
 * (TSK-53, where every request for an archived tee wrote two error lines). A real failure, a GraphQL error or a bad
 * HTTP response, still logs as an error. fetch is stubbed: no request leaves the machine.
 */
import { afterEach, beforeEach, mock, test } from "node:test"
import assert from "node:assert/strict"

// lib/shopify reads these when it loads, so they are set before the dynamic import below. Placeholders only.
process.env.SHOPIFY_STORE_DOMAIN = "test-store.example"
process.env.SHOPIFY_STOREFRONT_ACCESS_TOKEN = "test-token"

type FetchReply = { status: number; body: string }

let errors: ReturnType<typeof mock.method>
let fetchCalls = 0

function stubFetch(reply: FetchReply | Error) {
  mock.method(globalThis, "fetch", async () => {
    fetchCalls++
    if (reply instanceof Error) throw reply
    return new Response(reply.body, { status: reply.status, headers: { "Content-Type": "application/json" } })
  })
}

const json = (status: number, value: unknown): FetchReply => ({ status, body: JSON.stringify(value) })

async function getProduct(handle: string) {
  const shopify = await import("../shopify")
  return shopify.getProduct(handle)
}

beforeEach(() => {
  fetchCalls = 0
  errors = mock.method(console, "error", () => {})
})

afterEach(() => mock.restoreAll())

test("a product the storefront does not carry returns nothing and logs no error", async () => {
  stubFetch(json(200, { data: { product: null } }))
  assert.equal(await getProduct("434-media-t-shirt"), undefined)
  assert.equal(fetchCalls, 1)
  assert.equal(errors.mock.callCount(), 0)
})

test("a product Shopify returns is reshaped and logs no error", async () => {
  stubFetch(
    json(200, {
      data: {
        product: {
          id: "gid://shopify/Product/9001",
          handle: "txmx-boxing-founders-tee",
          title: "TXMX Boxing Founders Tee",
          tags: [],
          images: { edges: [{ node: { url: "https://cdn.example/tee.png", altText: "Tee", width: 1, height: 1 } }] },
          variants: { edges: [{ node: { id: "gid://shopify/ProductVariant/1001" } }] },
        },
      },
    }),
  )
  const product = await getProduct("txmx-boxing-founders-tee")
  assert.equal(product?.handle, "txmx-boxing-founders-tee")
  assert.deepEqual(product?.variants, [{ id: "gid://shopify/ProductVariant/1001" }])
  assert.equal(errors.mock.callCount(), 0)
})

test("a GraphQL error still logs as an error and throws", async () => {
  stubFetch(json(200, { errors: [{ message: "Throttled" }] }))
  await assert.rejects(getProduct("txmx-boxing-founders-tee"))
  assert.equal(errors.mock.callCount(), 1)
  assert.equal(errors.mock.calls[0].arguments[0], "Error fetching product from Shopify:")
})

test("an HTTP failure still logs as an error and throws", async () => {
  stubFetch({ status: 503, body: "<html>Service Unavailable</html>" })
  await assert.rejects(getProduct("txmx-boxing-founders-tee"))
  assert.equal(errors.mock.callCount(), 1)
  assert.equal(errors.mock.calls[0].arguments[0], "Error fetching product from Shopify:")
})

test("a network failure still logs as an error and throws", async () => {
  stubFetch(new TypeError("fetch failed"))
  await assert.rejects(getProduct("txmx-boxing-founders-tee"))
  assert.equal(errors.mock.callCount(), 1)
})

test("an error status without product data is not taken for a missing product", async () => {
  stubFetch(json(502, { message: "Bad gateway" }))
  assert.equal(await getProduct("txmx-boxing-founders-tee"), undefined)
  assert.equal(errors.mock.callCount(), 1)
  assert.equal(errors.mock.calls[0].arguments[0], "Unexpected Shopify product response:")
})

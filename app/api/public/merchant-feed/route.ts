import { getProducts } from "@/lib/shopify"
import { merchantFeedRows, merchantFeedTsv } from "@/lib/shopify/merchant-feed"

/**
 * GET /api/public/merchant-feed — the Merchant Center supplemental feed (lib/shopify/merchant-feed.ts).
 *
 * Public and read-only: it lists what the shop pages already show (product handles and variant ids) and nothing else.
 * Merchant Center fetches it once a day. On a Shopify failure it answers 503 rather than an empty feed, so a failed
 * fetch is reported in Merchant Center instead of looking like a store with no products.
 */
export const dynamic = "force-dynamic"

export async function GET() {
  try {
    const rows = merchantFeedRows(await getProducts({}))
    if (rows.length === 0) throw new Error("Shopify returned no products")
    return new Response(merchantFeedTsv(rows), {
      headers: {
        "Content-Type": "text/tab-separated-values; charset=utf-8",
        "Cache-Control": "public, max-age=0, s-maxage=3600",
      },
    })
  } catch (error) {
    console.error("[merchant-feed] could not build the feed:", error)
    return new Response("Feed unavailable\n", { status: 503, headers: { "Content-Type": "text/plain" } })
  }
}

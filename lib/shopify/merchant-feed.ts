/**
 * A Google Merchant Center supplemental feed that gives every Shopify variant its landing page on this site, and its
 * weight.
 *
 * The Shopify app's data source submits each variant with a link on the store's own domain
 * (`<store>.myshopify.com/products/<handle>?variant=<id>`), and that source takes no attribute rules, so the link
 * cannot be rewritten inside Merchant Center. A supplemental source can override it: Merchant Center fetches this
 * feed daily (app/api/public/merchant-feed/route.ts) and replaces `link` on each item whose `id` matches. The product
 * page turns `?variant=<id>` into the site's own option selection (lib/shopify-storefront-redirects.ts) and keeps the
 * listing's tracking parameters (`LISTING_PARAMS`).
 *
 * The Shopify app submits no weight, and the shipping rates go by weight, so Google showed the highest one on a
 * shirt that ships at the lowest (2026-12-22; TSK-95). `shipping_weight` gives it the variant's own.
 *
 * Only `id`, `link` and `shipping_weight` are sent: a supplemental source changes nothing it does not name, and a blank
 * cell changes nothing either.
 */

/**
 * The Shopify app's item id is `<prefix><numeric product id>_<numeric variant id>`. The prefix must match the ids
 * Merchant Center shows for the Shopify source exactly, or no row matches an item and the feed changes nothing.
 */
export const MERCHANT_OFFER_ID_PREFIX = "shopify_US_"

/** The site's canonical origin: the website Merchant Center has verified and claimed. */
export const SITE_ORIGIN = "https://www.434media.com"

/**
 * The parameters the Shopify app puts after `?variant=` on the links it submits, kept so analytics still attributes
 * visits from Google's free listings. The product page keeps every parameter but `variant` when it selects the variant.
 */
export const LISTING_PARAMS =
  "country=US&currency=USD&utm_medium=product_sync&utm_source=google&utm_content=sag_organic&utm_campaign=sag_organic"

type FeedVariant = { id: string; weight?: number | null; weightUnit?: string }
type FeedProduct = { id: string; handle: string; variants: FeedVariant[] }

export type FeedRow = { id: string; link: string; weight: string }

/** Shopify's weight units, as Merchant Center writes them. */
const WEIGHT_UNITS: Record<string, string> = { POUNDS: "lb", OUNCES: "oz", GRAMS: "g", KILOGRAMS: "kg" }

/** `0.22 lb`; blank when Shopify has no weight for the variant. */
function shippingWeight({ weight, weightUnit }: FeedVariant): string {
  const unit = WEIGHT_UNITS[weightUnit ?? ""]
  return weight && weight > 0 && unit ? `${weight} ${unit}` : ""
}

/** `gid://shopify/ProductVariant/47541392474354` → `47541392474354`; null for anything else. */
export function numericShopifyId(gid: string, kind: "Product" | "ProductVariant"): string | null {
  const m = new RegExp(`^gid://shopify/${kind}/(\\d+)$`).exec(gid)
  return m ? m[1] : null
}

/** One row per variant, in the order Shopify returns them. A product or variant with an unreadable id is skipped. */
export function merchantFeedRows(products: FeedProduct[]): FeedRow[] {
  const rows: FeedRow[] = []
  for (const product of products) {
    const productId = numericShopifyId(product.id, "Product")
    if (!productId || !/^[a-z0-9-]+$/.test(product.handle)) continue
    for (const variant of product.variants) {
      const variantId = numericShopifyId(variant.id, "ProductVariant")
      if (!variantId) continue
      rows.push({
        id: `${MERCHANT_OFFER_ID_PREFIX}${productId}_${variantId}`,
        link: `${SITE_ORIGIN}/product/${product.handle}?variant=${variantId}&${LISTING_PARAMS}`,
        weight: shippingWeight(variant),
      })
    }
  }
  return rows
}

/** Tab-separated, with a header row: the format Merchant Center reads from a scheduled fetch. */
export function merchantFeedTsv(rows: FeedRow[]): string {
  return ["id\tlink\tshipping_weight", ...rows.map((r) => `${r.id}\t${r.link}\t${r.weight}`)].join("\n") + "\n"
}

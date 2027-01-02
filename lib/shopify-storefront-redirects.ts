/**
 * The Shopify store behind /shop is headless: its theme sends every storefront page to this site by swapping the
 * hostname and keeping the path and query (myshopify.com/products/<handle>?variant=<id> → next-434media.vercel.app →
 * www.434media.com/products/<handle>?variant=<id>). Shopify's paths are not this site's paths, so each storefront path
 * the theme can produce is mapped here to the page that shows it. Google Merchant Center follows exactly that chain
 * from the product links the Shopify channel submits, and a 404 at the end disapproves the product.
 *
 * Next.js redirects keep the query string, so `?variant=` survives to the product page, which turns it into the site's
 * own option selection (`variantSelectionQuery` below).
 */

type Redirect = { source: string; destination: string; permanent: true }

/**
 * Collections that exist in Shopify with nothing to sell, taken off the site (founder, 2026-12-31). Their addresses go
 * to the shop, and lib/shopify leaves them out of every list. To bring one back, take its handle out of here, then
 * give it a banner film in lib/collection-images.ts and a tile in the search panel.
 */
export const REMOVED_COLLECTIONS = ["milcityusa", "devsa", "434-media"]
const REMOVED = REMOVED_COLLECTIONS.join("|")

export const SHOPIFY_STOREFRONT_REDIRECTS: Redirect[] = [
  // A product, alone or inside a collection.
  { source: "/products/:handle", destination: "/product/:handle", permanent: true },
  { source: "/collections/:collection/products/:handle", destination: "/product/:handle", permanent: true },
  // The product and collection indexes, and Shopify's built-in everything collection.
  { source: "/products", destination: "/shop", permanent: true },
  { source: "/collections", destination: "/shop", permanent: true },
  { source: "/collections/all", destination: "/shop", permanent: true },
  // A collection that was taken off the site, at Shopify's address and at this site's own.
  { source: `/collections/:collection(${REMOVED})`, destination: "/shop", permanent: true },
  { source: `/search/:collection(${REMOVED})`, destination: "/shop", permanent: true },
  // A collection: the site lists one at /search/<handle>, the same handle.
  { source: "/collections/:collection", destination: "/search/:collection", permanent: true },
  // The cart lives in a drawer on the shop pages, not at its own address.
  { source: "/cart", destination: "/shop", permanent: true },
  // Shopify's generated policy pages: the site has its own privacy page, and shows Shopify's refund and shipping text.
  { source: "/policies/privacy-policy", destination: "/privacy-policy", permanent: true },
  { source: "/policies/refund-policy", destination: "/refund-policy", permanent: true },
  { source: "/policies/shipping-policy", destination: "/shipping-policy", permanent: true },
]

type VariantLike = { id: string; selectedOptions: { name: string; value: string }[] }

/**
 * Shopify's storefront names a variant by its numeric id (`?variant=47541392474354`); the Storefront API gives the same
 * variant as `gid://shopify/ProductVariant/47541392474354`. The site selects a variant by its options, lower-cased
 * option name to value (`?color=Black&size=M`), which is what the variant selector reads and writes.
 *
 * Returns the query string to land on with the variant's options in place of `variant` and every other parameter kept
 * (a campaign tag, for one), or null when there is no `variant` or it names no variant of this product, in which case
 * the page renders as it is.
 */
export function variantSelectionQuery(
  variants: VariantLike[],
  searchParams: Record<string, string | string[] | undefined>,
): string | null {
  const raw = searchParams.variant
  const variantId = Array.isArray(raw) ? raw[0] : raw
  if (!variantId || !/^\d+$/.test(variantId)) return null

  const variant = variants.find((v) => v.id === `gid://shopify/ProductVariant/${variantId}`)
  if (!variant) return null

  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(searchParams)) {
    if (key === "variant" || value === undefined) continue
    for (const v of Array.isArray(value) ? value : [value]) params.append(key, v)
  }
  for (const option of variant.selectedOptions) params.set(option.name.toLowerCase(), option.value)
  return params.toString()
}

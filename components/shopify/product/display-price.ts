import type { Money, Product } from "../../../lib/shopify/types"

/**
 * The price a product's page shows. It is the price of the variants that match what the shopper has chosen so far: one
 * price when they all cost the same, and otherwise the lowest, marked `from`. A choice that matches no variant falls
 * back to the whole product. Prices always come from Shopify, the same place checkout reads them.
 */
export function displayPrice(
  product: Pick<Product, "variants" | "priceRange">,
  chosen: Record<string, string | undefined>,
): { price: Money; from: boolean } {
  const matching = product.variants.filter((variant) =>
    variant.selectedOptions.every((option) => {
      const choice = chosen[option.name.toLowerCase()]
      return !choice || choice === option.value
    }),
  )
  const prices = (matching.length > 0 ? matching : product.variants).map((variant) => variant.price)
  if (prices.length === 0) {
    const { minVariantPrice, maxVariantPrice } = product.priceRange
    return { price: minVariantPrice, from: Number(minVariantPrice.amount) !== Number(maxVariantPrice.amount) }
  }
  const lowest = prices.reduce((low, price) => (Number(price.amount) < Number(low.amount) ? price : low))
  return { price: lowest, from: prices.some((price) => Number(price.amount) !== Number(lowest.amount)) }
}

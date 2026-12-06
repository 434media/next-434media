import { shopifyFetch } from "@/lib/shopify"
import { policyContent, type PolicyKind, type ShopPolicy } from "@/lib/shop-policy-content"

export { POLICY_PAGES, type PolicyKind } from "@/lib/shop-policy-content"

/**
 * The shop's refund and shipping policies, read from Shopify so Shopify stays their one source: the text is written
 * and changed in the Shopify admin (Settings → Policies), never here. The site shows them at /refund-policy and
 * /shipping-policy, which Google's store review looks for.
 */

const shopPoliciesQuery = /* GraphQL */ `
  query shopPolicies {
    shop {
      refundPolicy { title body }
      shippingPolicy { title body }
    }
  }
`

export async function getShopPolicy(kind: PolicyKind): Promise<{ title: string; html: string } | null> {
  const res = await shopifyFetch<{
    data: { shop: { refundPolicy: ShopPolicy; shippingPolicy: ShopPolicy } }
  }>({ query: shopPoliciesQuery })
  const shop = res.body.data.shop
  return policyContent(kind === "refund" ? shop.refundPolicy : shop.shippingPolicy)
}

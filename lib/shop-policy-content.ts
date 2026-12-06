import DOMPurify from "isomorphic-dompurify"

/** The shop policy pages and the pure half of reading them (lib/shop-policies.ts fetches). */

export type PolicyKind = "refund" | "shipping"

export const POLICY_PAGES: Record<PolicyKind, { path: string; title: string }> = {
  refund: { path: "/refund-policy", title: "Refund Policy" },
  shipping: { path: "/shipping-policy", title: "Shipping Policy" },
}

export type ShopPolicy = { title: string; body: string } | null

/** Sanitized policy HTML with its title, or null when Shopify has no text for it (the page then 404s). */
export function policyContent(policy: ShopPolicy): { title: string; html: string } | null {
  if (!policy) return null
  const html = DOMPurify.sanitize(policy.body ?? "", { USE_PROFILES: { html: true } }).trim()
  // Text, not just markup: an empty paragraph is an empty policy.
  const text = DOMPurify.sanitize(html, { ALLOWED_TAGS: [], KEEP_CONTENT: true })
  if (text.replace(/&nbsp;|\u00a0/g, " ").trim() === "") return null
  return { title: policy.title?.trim() || "", html }
}

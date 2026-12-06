import sanitizeHtml from "sanitize-html"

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
  // sanitize-html, not DOMPurify: isomorphic-dompurify loads jsdom, which fails to load on Vercel's runtime.
  const html = sanitizeHtml(policy.body ?? "", {
    allowedTags: ["p", "br", "strong", "b", "em", "i", "u", "h2", "h3", "h4", "ul", "ol", "li", "a", "span", "div"],
    allowedAttributes: { a: ["href"] },
    allowedSchemes: ["https", "mailto", "tel"],
  }).trim()
  // Text, not just markup: an empty paragraph is an empty policy.
  const text = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
  if (text.replace(/&nbsp;|\u00a0/g, " ").trim() === "") return null
  return { title: policy.title?.trim() || "", html }
}

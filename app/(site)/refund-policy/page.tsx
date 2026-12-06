import type { Metadata } from "next"
import { PolicyPage } from "@/components/shop/PolicyPage"

// Shopify holds the text (lib/shop-policies.ts), read per request: a Shopify edit shows at once, and the build never
// needs Shopify's credentials (CI builds without them).
export const dynamic = "force-dynamic"

export const metadata: Metadata = {
  title: "Refund Policy",
  description: "Returns and refunds for orders from the 434 MEDIA shop.",
  alternates: { canonical: "/refund-policy" },
}

export default function RefundPolicyPage() {
  return <PolicyPage kind="refund" />
}

import type { Metadata } from "next"
import { PolicyPage } from "@/components/shop/PolicyPage"

// Shopify holds the text (lib/shop-policies.ts); an hour's cache keeps a Shopify edit live the same day.
export const revalidate = 3600

export const metadata: Metadata = {
  title: "Refund Policy",
  description: "Returns and refunds for orders from the 434 MEDIA shop.",
  alternates: { canonical: "/refund-policy" },
}

export default function RefundPolicyPage() {
  return <PolicyPage kind="refund" />
}

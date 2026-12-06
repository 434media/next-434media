import type { Metadata } from "next"
import { PolicyPage } from "@/components/shop/PolicyPage"

// Shopify holds the text (lib/shop-policies.ts); an hour's cache keeps a Shopify edit live the same day.
export const revalidate = 3600

export const metadata: Metadata = {
  title: "Shipping Policy",
  description: "How and when orders from the 434 MEDIA shop ship.",
  alternates: { canonical: "/shipping-policy" },
}

export default function ShippingPolicyPage() {
  return <PolicyPage kind="shipping" />
}

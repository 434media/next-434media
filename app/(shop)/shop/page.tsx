import type { Metadata } from "next"
import { RECORD_MEDIA } from "@/lib/work-media"
import ShopClient from "./ShopClient"

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://www.434media.com"

export const metadata: Metadata = {
  title: "TXMX Boxing | Shop Premium Boxing Merchandise",
  description:
    "Shop TXMX Boxing: premium apparel rooted in Texas-Mexico boxing culture. Founder's tees, fight gear and limited drops from 434 MEDIA.",
  keywords: [
    "TXMX Boxing",
    "boxing merchandise",
    "boxing apparel",
    "Texas boxing",
    "TXMX clothing",
    "boxing t-shirts",
    "fight gear",
    "434 MEDIA shop",
  ],
  alternates: {
    canonical: "/shop",
  },
  openGraph: {
    title: "TXMX Boxing | Premium Boxing Merchandise",
    description:
      "Premium boxing-inspired apparel rooted in Texas-Mexico culture. Shop founder's tees, fight gear, and limited drops.",
    url: `${siteUrl}/shop`,
    siteName: "434 MEDIA",
    images: [
      {
        url: `${siteUrl}/opengraph-image`,
        width: 1200,
        height: 630,
        alt: "TXMX Boxing — Premium Boxing Merchandise",
      },
    ],
    locale: "en_US",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "TXMX Boxing | Premium Boxing Merchandise",
    description:
      "Premium boxing-inspired apparel rooted in Texas-Mexico culture. Shop founder's tees and limited drops.",
    images: [`${siteUrl}/twitter-image`],
    creator: "@434media",
    site: "@434media",
  },
}

// The film is the one the Work page publishes for TXMX Boxing, so the two pages cannot drift to a file that is gone.
const { detail, tile } = RECORD_MEDIA["txmx-boxing"]

export default function ShopPage() {
  return <ShopClient film={detail?.mp4} still={tile?.wide} />
}

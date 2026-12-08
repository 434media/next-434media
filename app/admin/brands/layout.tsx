import type { Metadata } from "next"
import RefreshWhenSignedIn from "@/components/admin/RefreshWhenSignedIn"
import { gateAdminPage } from "@/lib/admin-page-gate"

// The Brands area carries each brand's profile and brand book: staff only, never indexed (as /admin/brand).
export const metadata: Metadata = {
  title: "Brands",
  robots: { index: false, follow: false },
}

// Server role gate (security log ADM-6): roles from ADMIN_PAGE_ROLES in lib/admin-roles.ts.
export default async function BrandsLayout({ children }: { children: React.ReactNode }) {
  if ((await gateAdminPage("/admin/brands")) === "signed_out") return <RefreshWhenSignedIn />
  return children
}

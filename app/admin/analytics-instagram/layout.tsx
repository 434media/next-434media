import RefreshWhenSignedIn from "@/components/admin/RefreshWhenSignedIn"
import { gateAdminPage } from "@/lib/admin-page-gate"

// Server role gate for this page group (security log ADM-6): roles from ADMIN_PAGE_ROLES in lib/admin-roles.ts.
export default async function AnalyticsInstagramLayout({ children }: { children: React.ReactNode }) {
  if ((await gateAdminPage("/admin/analytics-instagram")) === "signed_out") return <RefreshWhenSignedIn />
  return children
}

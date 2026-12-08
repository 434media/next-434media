import RefreshWhenSignedIn from "@/components/admin/RefreshWhenSignedIn"
import { gateAdminPage } from "@/lib/admin-page-gate"

// Server role gate for this page group (security log ADM-6): roles from ADMIN_PAGE_ROLES in lib/admin-roles.ts.
export default async function OpportunitiesSettingsLayout({ children }: { children: React.ReactNode }) {
  if ((await gateAdminPage("/admin/opportunities/settings")) === "signed_out") return <RefreshWhenSignedIn />
  return children
}

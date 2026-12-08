import { forbidden } from "next/navigation"
import { getSession } from "./auth"
import { ADMIN_PAGE_ROLES, canOpenAdminPage } from "./admin-roles"

/**
 * The server gate for an admin page group (security log ADM-6). A section's layout.tsx calls it with its own path, the
 * key it has in ADMIN_PAGE_ROLES (lib/admin-roles.ts), the same table the browser's AdminRoleGuard reads.
 *
 * It runs in a section layout rather than the admin root layout or proxy.ts: a layout re-renders when navigation enters
 * its segment, so every way into the section passes it, and getSession re-checks the roster (the proxy reads only the
 * cookie's role). The page's data comes from APIs that enforce the same matrix (ADM-5); this keeps the page itself
 * from rendering for a role it is not for.
 *
 *  - no session: "signed_out". The layout renders RefreshWhenSignedIn, so the admin shell shows its sign-in form and
 *    the page renders on the server once the visitor signs in;
 *  - a role the table does not admit: forbidden() (403);
 *  - otherwise: "ok".
 */
export async function gateAdminPage(path: keyof typeof ADMIN_PAGE_ROLES): Promise<"ok" | "signed_out"> {
  const session = await getSession()
  if (!session) return "signed_out"
  if (!canOpenAdminPage(session.role, path)) {
    console.warn(`[admin-page-gate] ${session.email} (${session.role}) refused ${path}`)
    forbidden()
  }
  return "ok"
}

import type { Metadata } from "next"
import { forbidden } from "next/navigation"
import RefreshWhenSignedIn from "@/components/admin/RefreshWhenSignedIn"
import { CleanupScreen } from "@/components/admin/people/CleanupScreen"
import { founderPageAccess } from "@/lib/founder-guard"

// The Cleanup screen (TSK-117, the plan's section 4): the founder reads the plan's one counts line, clicks Move to the
// Lookup, and can undo a run. Founder only, guarded here on the server before anything renders; its routes
// (app/api/admin/core/cleanup/) run the same guard. Reached from the People page's Lookup tab.
export const metadata: Metadata = {
  title: "Cleanup",
  robots: { index: false, follow: false },
}

export default async function CleanupPage() {
  const access = await founderPageAccess("/admin/people/cleanup")
  if (access === "signed_out") return <RefreshWhenSignedIn />
  if (access === "forbidden") forbidden()
  return <CleanupScreen />
}

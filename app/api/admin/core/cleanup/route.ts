import { NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { listCleanupRuns, recountCleanup } from "@/lib/core-model/cleanup-server"
import { viewerOf } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 60

// GET /api/admin/core/cleanup — the Cleanup screen (TSK-117): the latest runs, newest first, and a recount of what the
// CRM and the Lookup hold now. Founder only. Counts and ids only: no names, emails or phones.
export async function GET() {
  const auth = await requireFounder("GET /api/admin/core/cleanup")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    const viewer = await viewerOf(auth.session)
    const [runs, totals] = await Promise.all([listCleanupRuns(), recountCleanup(viewer)])
    return NextResponse.json({ success: true, data: { runs, totals } })
  } catch (error) {
    console.error("[GET /api/admin/core/cleanup]", error)
    return NextResponse.json({ error: "Failed to load the cleanup runs" }, { status: 500 })
  }
}

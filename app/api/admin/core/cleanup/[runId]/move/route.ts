import { type NextRequest, NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { moveCleanupBatch } from "@/lib/core-model/cleanup-server"
import { coreErrorResponse, viewerOf } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 300

type Ctx = { params: Promise<{ runId: string }> }

// POST /api/admin/core/cleanup/[runId]/move — Move to the Lookup (TSK-117, the plan's 4.2): the run's next batch of at
// most 200 records, one transaction each. The founder's click on the Cleanup screen; the screen calls again until the
// run is done. A failure stops the run where it is, and the next call resumes there. Founder only.
export async function POST(_request: NextRequest, ctx: Ctx) {
  const auth = await requireFounder("POST /api/admin/core/cleanup/[runId]/move")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { runId } = await ctx.params
  try {
    const progress = await moveCleanupBatch(runId, auth.session.email, await viewerOf(auth.session))
    return NextResponse.json({ success: true, data: progress })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/cleanup/[runId]/move", error)
  }
}

import { type NextRequest, NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { addCleanupBatch } from "@/lib/core-model/cleanup-add-server"
import { coreErrorResponse, viewerOf } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 300

type Ctx = { params: Promise<{ runId: string }> }

// POST /api/admin/core/cleanup/[runId]/add — Add to the CRM (TSK-117, the plan's 5.4): the add run's next batch of at most
// 200 people, made or restored, each with their company. The founder's click on the Cleanup screen; the screen calls again
// until the run is done. A failure stops the run where it is, and the next call resumes there. Founder only.
export async function POST(_request: NextRequest, ctx: Ctx) {
  const auth = await requireFounder("POST /api/admin/core/cleanup/[runId]/add")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { runId } = await ctx.params
  try {
    const progress = await addCleanupBatch(runId, auth.session.email, await viewerOf(auth.session))
    return NextResponse.json({ success: true, data: progress })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/cleanup/[runId]/add", error)
  }
}

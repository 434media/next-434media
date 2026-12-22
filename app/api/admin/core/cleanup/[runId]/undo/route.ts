import { type NextRequest, NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { undoAddBatch } from "@/lib/core-model/cleanup-add-server"
import { cleanupRunKind, undoCleanupBatch } from "@/lib/core-model/cleanup-server"
import { coreErrorResponse, viewerOf } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 300

type Ctx = { params: Promise<{ runId: string }> }

// POST /api/admin/core/cleanup/[runId]/undo — Undo this run (TSK-117, the plan's 4.2): restore the next 200 records
// still marked with this run, reopening the links the move ended. A record already restored by hand is left as it is;
// notes the move wrote stay, as history. An add run is undone the other way: what it added or restored goes to the Lookup,
// and what was edited, moved or used since is left alone. The screen calls again until the run is undone. Founder only.
export async function POST(_request: NextRequest, ctx: Ctx) {
  const auth = await requireFounder("POST /api/admin/core/cleanup/[runId]/undo")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { runId } = await ctx.params
  try {
    const undo = (await cleanupRunKind(runId)) === "add" ? undoAddBatch : undoCleanupBatch
    const progress = await undo(runId, auth.session.email, await viewerOf(auth.session))
    return NextResponse.json({ success: true, data: progress })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/cleanup/[runId]/undo", error)
  }
}

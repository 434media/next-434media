import { type NextRequest, NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { planCleanup, scanLists } from "@/lib/core-model/cleanup-server"
import { coreErrorResponse, readJson, viewerOf } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 120

// POST /api/admin/core/cleanup/plan — make a Cleanup plan (TSK-117, the plan's 4.1): classify every stored Person and
// Organization and store the result as a proposed run. Moves nothing and writes no contact; Move on the Cleanup screen
// does that, on the founder's click. Founder only. Body: { two_way_emails?, two_way_domains?, two_way_names?, customer_names?,
// reviewed_ids?: string[] }: the 434 inbox scan's two-way correspondents (ties C and H), QuickBooks' recent customers (tie
// I), and the records read by hand and left out, the only ones from the old lists a plan may move; the lists themselves are
// not kept. Returns the run: its counts and the one counts line.
export async function POST(request: NextRequest) {
  const auth = await requireFounder("POST /api/admin/core/cleanup/plan")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = (await readJson(request)) ?? {}
  try {
    const run = await planCleanup({ actor: auth.session.email, viewer: await viewerOf(auth.session), ...scanLists(body) })
    return NextResponse.json({ success: true, data: run }, { status: 201 })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/cleanup/plan", error)
  }
}

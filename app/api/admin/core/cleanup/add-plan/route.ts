import { type NextRequest, NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { addRequest, planAdd } from "@/lib/core-model/cleanup-add-server"
import { coreErrorResponse, readJson } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 120

// POST /api/admin/core/cleanup/add-plan — make an add plan (TSK-117, the plan's 5.4): decide what each person on the list is
// to the CRM (lib/core-model/cleanup-add.ts) and store the result as a proposed run. Writes no contact; Add to the CRM on
// the Cleanup screen does that, on the founder's click. Founder only. Body: { people: [{ email, name?, sources?: string[] }],
// restore_ids?: string[] }, at most 2,000 in all. Returns the run (its counts and the one counts line) and `left_out`: why
// each entry left out was, by its place in `people` (`row`, from 0) or its `restore_id`.
export async function POST(request: NextRequest) {
  const auth = await requireFounder("POST /api/admin/core/cleanup/add-plan")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = await readJson(request)
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  try {
    const run = await planAdd({ actor: auth.session.email, ...addRequest(body) })
    return NextResponse.json({ success: true, data: run }, { status: 201 })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/cleanup/add-plan", error)
  }
}

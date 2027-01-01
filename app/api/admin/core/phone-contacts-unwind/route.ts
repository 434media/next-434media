import { type NextRequest, NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { requireFounderStepUp } from "@/lib/founder-step-up-server"
import { previewUnwind, runUnwindBatch, unwindRequest } from "@/lib/core-model/phone-contacts-unwind-server"
import { coreErrorResponse, readJson } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 300

// GET /api/admin/core/phone-contacts-unwind — the dry run of taking the phone's contacts out of the CRM (TSK-217): how
// many people and companies would be deleted, trimmed, kept or held, what goes with them, and a fingerprint of exactly
// that. Founder only. Writes nothing, and returns counts only: no name, address, phone or id.
export async function GET() {
  const auth = await requireFounder("GET /api/admin/core/phone-contacts-unwind")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    return NextResponse.json({ success: true, data: await previewUnwind() })
  } catch (error) {
    return coreErrorResponse("GET /api/admin/core/phone-contacts-unwind", error)
  }
}

// POST /api/admin/core/phone-contacts-unwind — carry it out, a batch at a time. It cannot be undone. Founder only, with
// Touch ID in the last ten minutes. Body: { fingerprint } from the dry run he approved. Refused (409) when the contacts
// have changed since. Send the same body again until `finished` is true: a later batch does only what that dry run
// counted, and leaves alone anything changed since. Safe to send again after a failure. Returns counts only.
export async function POST(request: NextRequest) {
  const auth = await requireFounder("POST /api/admin/core/phone-contacts-unwind")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const step = await requireFounderStepUp("contacts-delete", "POST /api/admin/core/phone-contacts-unwind")
  if ("error" in step) return NextResponse.json({ error: step.error, ...(step.stepUp ? { stepUp: step.stepUp } : {}) }, { status: step.status })
  const body = await readJson(request)
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  try {
    return NextResponse.json({ success: true, data: await runUnwindBatch(unwindRequest(body), auth.session.email) })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/phone-contacts-unwind", error)
  }
}

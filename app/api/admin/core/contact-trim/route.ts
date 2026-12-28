import { type NextRequest, NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { previewContactTrim, trimContacts, trimRequest } from "@/lib/core-model/contact-trim-server"
import { coreErrorResponse, readJson } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"
export const maxDuration = 120

// GET /api/admin/core/contact-trim — the dry run (the founder's rule of 2026-12-28: a contact is a name, phone, company,
// email and plain business details): how many people still hold each personal detail the phone import brought over, and
// their ids. Founder only. Writes nothing, and returns names of fields, counts and ids only: never a value.
export async function GET() {
  const auth = await requireFounder("GET /api/admin/core/contact-trim")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    return NextResponse.json({ success: true, data: await previewContactTrim() })
  } catch (error) {
    console.error("[GET /api/admin/core/contact-trim]", error)
    return NextResponse.json({ error: "Failed to count the personal details" }, { status: 500 })
  }
}

// POST /api/admin/core/contact-trim — take them out of these people and their history. Founder only. Body: { people:
// [{ id, notes?: string, title?: string }] }, at most 100: `notes` replaces the person's notes; left out, a note that came
// from the phone is removed and one typed in the CRM stays. `title` sets the job title. Merged-away records are trimmed by
// their own id; one in the Lookup is left alone. The values are not kept anywhere in the CRM; the phone still has them.
// Safe to send again. Returns what happened to each id.
export async function POST(request: NextRequest) {
  const auth = await requireFounder("POST /api/admin/core/contact-trim")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = await readJson(request)
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  try {
    return NextResponse.json({ success: true, data: await trimContacts(trimRequest(body), auth.session.email) })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/contact-trim", error)
  }
}

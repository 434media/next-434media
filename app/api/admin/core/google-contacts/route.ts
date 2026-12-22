import { NextResponse } from "next/server"
import { requireContactsOwner } from "@/lib/google-contacts/guard"
import { syncStatus } from "@/lib/google-contacts/server"

export const runtime = "nodejs"

// GET /api/admin/core/google-contacts — the sync's status for the founder: configured, connected, whether
// the grant is read only, the phase and the last run. Anyone else gets 401/403 (the People page uses that to leave the
// panel out).
export async function GET() {
  const gate = await requireContactsOwner("GET /api/admin/core/google-contacts")
  if ("response" in gate) return gate.response
  try {
    return NextResponse.json({ success: true, data: await syncStatus() }, { headers: { "cache-control": "private, no-store" } })
  } catch (error) {
    console.error("[GET /api/admin/core/google-contacts]", error instanceof Error ? error.name : "error")
    return NextResponse.json({ error: "Failed to read the sync status" }, { status: 500 })
  }
}

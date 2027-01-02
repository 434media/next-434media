import { type NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth"
import { getLookupView, getVisibleCoreView } from "@/lib/core-model/read"
import { firestoreCoreStore } from "@/lib/core-model/firestore-store"
import { normalizeEmail } from "@/lib/core-model/identity"
import { restoreFromLookup, type LookupKind } from "@/lib/core-model/lookup-move"
import { coreErrorResponse, optString, readJson, viewerOf } from "@/lib/core-model/route-helpers"

export const runtime = "nodejs"

// POST /api/admin/core/lookup/restore — Restore from the Lookup (TSK-117): clears the mark and reopens the links the
// move ended; the record returns to the CRM as it was, and the restore is written to its history. A person's click,
// never automatic. Anyone who may see the record may restore it (the spec: "until someone restores them").
// Body: { kind: "person" | "organization", id } from the Lookup tab, or { activity_id } from an inbox arrival marked
// "In the Lookup", which restores the person the arrival's address belongs to.
export async function POST(request: NextRequest) {
  const auth = await requireAdmin()
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = await readJson(request)
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  const viewer = await viewerOf(auth.session)
  try {
    let kind: LookupKind
    let id: string | undefined
    const activityId = optString(body.activity_id, 300)
    if (activityId) {
      // The arrival is unlinked from a Lookup person at read time, so the person is found by its address.
      const arrival = (await getVisibleCoreView(viewer)).activities.find((a) => a.id === activityId)
      const email = normalizeEmail(arrival?.contact.email)
      if (!arrival?.in_lookup || !email) return NextResponse.json({ error: "That arrival's sender is not in the Removed list" }, { status: 404 })
      kind = "person"
      id = (await getLookupView(viewer)).people.find((p) => !p.read_only && p.emails.includes(email))?.id
    } else {
      if (body.kind !== "person" && body.kind !== "organization") return NextResponse.json({ error: "kind must be person or organization" }, { status: 400 })
      kind = body.kind
      id = optString(body.id, 300)
    }
    if (!id) return NextResponse.json({ error: "Not found" }, { status: 404 })
    const record = await restoreFromLookup(firestoreCoreStore, { kind, id, actor: auth.session.email, viewer, via: "admin" })
    return NextResponse.json({ success: true, data: { kind, id: record.id, name: record.name } })
  } catch (error) {
    return coreErrorResponse("POST /api/admin/core/lookup/restore", error)
  }
}

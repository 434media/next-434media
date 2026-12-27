import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin } from "@/lib/auth"
import { getLeadById, appendLeadActivity } from "@/lib/firestore-leads"
import { convertLeadToClient, type NewClient } from "@/lib/firestore-crm"
import { clientForViewer } from "@/lib/deal-amounts"
import { dealViewerOf } from "@/lib/deal-owners"
import { trackLeadConverted } from "@/lib/ga4-events"
import type { ClientContact, ClientRecord, ClientStatus } from "@/types/crm-types"

export const runtime = "nodejs"

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}

// POST /api/admin/leads/[id]/convert
// Body: { initialStatus?: ClientStatus, isOpportunity?: boolean }
//
// Creates a crm_clients record from the lead and stamps the conversion link
// on both sides:
//   - lead.converted_to_client_id  → the new client's id
//   - client.notes contains a "Converted from lead {id}" preamble for audit
//
// Idempotent and transactional (M12): if the lead already has a converted_to_client_id, returns
// 409 with the existing client id rather than creating a duplicate.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params

  const lead = await getLeadById(id)
  if (!lead) return NextResponse.json({ error: "Lead not found" }, { status: 404 })

  if (lead.converted_to_client_id) {
    return NextResponse.json(
      {
        error: "Lead already converted",
        clientId: lead.converted_to_client_id,
      },
      { status: 409 },
    )
  }

  let body: { initialStatus?: ClientStatus; isOpportunity?: boolean }
  try {
    body = await req.json().catch(() => ({}))
  } catch {
    body = {}
  }

  // Build the contact array from the lead's name/email/phone
  const nameParts = (lead.name || "").trim().split(/\s+/)
  const firstName = nameParts[0] || ""
  const lastName = nameParts.slice(1).join(" ") || ""
  const contact: ClientContact = {
    id: `contact_${Date.now()}`,
    first_name: firstName,
    last_name: lastName,
    name: lead.name || lead.email,
    email: lead.email,
    phone: lead.phone,
    is_primary: true,
  }

  const conversionPreamble = `Converted from lead ${lead.id} on ${new Date().toISOString().split("T")[0]} by ${auth.session.email}.`
  const combinedNotes = lead.notes
    ? `${conversionPreamble}\n\n${lead.notes}`
    : conversionPreamble

  // Build the client record. We use the lead's company as the company_name
  // and the lead's name as the primary `name` field on the client record.
  // is_opportunity defaults true when the lead was actually `engaged` —
  // those are warm enough to enter the pipeline immediately.
  const isOpp =
    typeof body.isOpportunity === "boolean"
      ? body.isOpportunity
      : lead.status === "engaged"

  const newClient: NewClient = {
    name: lead.name || lead.email,
    company_name: lead.company || undefined,
    title: undefined,
    email: lead.email,
    phone: lead.phone,
    contacts: [contact],
    industry: lead.industry,
    status: body.initialStatus ?? "prospect",
    lead_source: lead.source,
    assigned_to: lead.assigned_to || auth.session.name || undefined,
    next_followup_date: lead.next_followup_date,
    notes: combinedNotes,
    is_opportunity: isOpp,
    // A newly converted lead enters the opportunity funnel at Discovery — the
    // first bottom-half stage — not mid-funnel at Proposal.
    disposition: isOpp ? "discovery" : undefined,
  }

  // One transaction (lib/lead-convert.ts, M12): the lead is read again, a lead
  // already converted is refused, and the client, its OPP reference and the
  // lead's conversion link are written together. A double-click or a second
  // tab gets the 409 below instead of a second client or OPP number.
  let converted: Awaited<ReturnType<typeof convertLeadToClient>>
  try {
    converted = await convertLeadToClient(id, newClient, auth.session.email)
  } catch (err) {
    console.error(`[POST /api/admin/leads/${id}/convert] conversion error:`, err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create client" },
      { status: 500 },
    )
  }
  const { outcome } = converted
  if (outcome.status === "not_found") {
    return NextResponse.json({ error: "Lead not found" }, { status: 404 })
  }
  if (outcome.status === "already_converted") {
    return NextResponse.json({ error: "Lead already converted", clientId: outcome.clientId }, { status: 409 })
  }
  const createdClient: ClientRecord = converted.client ?? ({ ...newClient, id: outcome.clientId } as ClientRecord)

  // The activity log is best-effort: the conversion itself is already saved.
  await appendLeadActivity(id, {
    type: "status_changed",
    detail: `${lead.status} → converted`,
  }).catch(() => {})
  await appendLeadActivity(id, {
    type: "converted",
    actor: auth.session.email,
    detail: `Converted to client ${createdClient.name || createdClient.id}`,
  }).catch(() => {})
  const updatedLead = await getLeadById(id).catch(() => null)

  // Fire-and-forget GA4 server-side event. This is the high-value funnel
  // event that lets us attribute revenue back to acquisition source.
  trackLeadConverted(
    {
      email: lead.email,
      platform: lead.platform,
      score: lead.score,
      source: lead.source,
    },
    createdClient.id,
  ).catch(() => {
    /* swallowed — analytics must not fail conversion */
  })

  // Whoever converted the lead is the deal's creator, so they are sent it back (lib/deal-owners.ts).
  const client = clientForViewer(createdClient, dealViewerOf(auth.session)) ?? { id: createdClient.id }
  return NextResponse.json({ success: true, client, lead: updatedLead })
}

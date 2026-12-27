import { type NextRequest, NextResponse } from "next/server"
import { getSession, hasFullAdmin, isAuthorizedAdmin } from "@/lib/auth"
import {
  getClients,
  getClientById,
  createClient,
  updateClient,
  deleteClient,
  getClientsByStatus,
} from "@/lib/firestore-crm"
import { amountsScope, dealForViewer, dealsForViewer, dealUpdatesFrom, isDealCreator } from "@/lib/deal-amounts"
import { afterClientUpdate } from "@/lib/opportunity-won"
import { clientDeleteRefusal } from "@/lib/client-delete"
import { withoutLookupRows } from "@/lib/core-model/client-rows"

// Check admin access
async function requireAdmin() {
  const session = await getSession()

  if (!session) {
    return { error: "Unauthorized", status: 401 }
  }

  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 }
  }

  return { session }
}

// Every answer below passes its deals through lib/deal-amounts.ts: a deal's amounts reach the founder and whoever created
// it, and are left out for everyone else (TSK-179). `amounts_scope` tells the page whether the amounts it was sent cover
// "all" deals or only the reader's "own", so it can label a total it makes from them.

// GET - Fetch all clients or filter by status
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const { session } = authResult
    const amounts_scope = amountsScope(session)
    const { searchParams } = new URL(request.url)
    const status = searchParams.get("status")
    const id = searchParams.get("id")

    // Get single client by ID
    if (id) {
      const client = await getClientById(id)
      if (!client) {
        return NextResponse.json(
          { error: "Client not found" },
          { status: 404 }
        )
      }
      return NextResponse.json({ success: true, client: dealForViewer(client, session), amounts_scope })
    }

    // Get clients by status filter
    if (status && status !== "all") {
      const clients = await getClientsByStatus(status)
      return NextResponse.json({ success: true, clients: dealsForViewer(clients, session), amounts_scope })
    }

    // Get all clients. ?fresh=1 skips the 30s list cache: that cache lives in
    // one server instance's memory, so the instance that served a save clears
    // it but another instance can still answer the reload after the save with
    // the pre-save record. The page asks for a fresh read right after a write.
    const fresh = searchParams.get("fresh") === "1"
    // Contacts moved to the Lookup are left out (TSK-117); ?id= still opens one.
    const clients = await withoutLookupRows(await getClients(fresh ? { fresh: true } : undefined))
    return NextResponse.json({ success: true, clients: dealsForViewer(clients, session), amounts_scope })
  } catch (error) {
    console.error("Error fetching clients:", error)
    return NextResponse.json(
      { error: "Failed to fetch clients" },
      { status: 500 }
    )
  }
}

// POST - Create a new client
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const body = await request.json()

    // Validate required fields
    if (!body.name?.trim()) {
      return NextResponse.json(
        { error: "Client name is required" },
        { status: 400 }
      )
    }

    const client = await createClient({
      name: body.name.trim(),
      company_name: body.company_name || "",
      department: body.department || "",  // For large clients with multiple departments
      title: body.title || "",
      email: body.email || "",
      phone: body.phone || "",
      contacts: body.contacts || [],
      industry: body.industry || "",
      website: body.website || "",
      address: body.address || "",
      city: body.city || "",
      state: body.state || "",
      zip_code: body.zip_code || "",
      status: body.status || "prospect",
      lead_source: body.lead_source || "",
      assigned_to: body.assigned_to || "",
      last_contact_date: body.last_contact_date || "",
      next_followup_date: body.next_followup_date || "",
      notes: body.notes || "",
      lifetime_value: body.lifetime_value || 0,
      monthly_retainer: body.monthly_retainer || 0,
      pitch_value: body.pitch_value || 0,
      instagram_handle: body.instagram_handle || "",
      linkedin_url: body.linkedin_url || "",
      source: body.source || "",
      brand: body.brand || "",
      is_opportunity: body.is_opportunity || false,
      disposition: body.disposition || undefined,
      doc: body.doc || undefined,
      web_links: body.web_links || [],
      docs: body.docs || [],
    }, authResult.session.email)

    // Whoever creates a deal is its creator on record: they may type its amounts and see them, here and afterwards.
    return NextResponse.json({ success: true, client: dealForViewer(client, authResult.session) }, { status: 201 })
  } catch (error) {
    console.error("Error creating client:", error)
    return NextResponse.json(
      { error: "Failed to create client" },
      { status: 500 }
    )
  }
}

// PUT - Update an existing client
export async function PUT(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const body = await request.json()

    if (!body.id) {
      return NextResponse.json(
        { error: "Client ID is required" },
        { status: 400 }
      )
    }

    const { id, ...sent } = body

    // Capture pre-update state so we only fire the won event on the actual
    // transition (not on subsequent re-saves of an already-won opportunity).
    const before = await getClientById(id)

    // Only someone who sees a deal's amounts can change them: the founder and its creator (TSK-179; it was "full admins",
    // security log ADM-5). The form sends the whole record, and for everyone else it never received the amounts, so what
    // it sends for them is left out and the rest saves: the stored amounts are neither changed nor blanked.
    const updates = dealUpdatesFrom(sent, authResult.session, before)

    const client = await updateClient(id, updates)

    // Fire-and-forget GA4 server-side event when an opportunity transitions to closed_won: the highest-value event in
    // the whole system, tying revenue back to the original acquisition source. Shared with the Ask panel's Confirm.
    afterClientUpdate(before, client)

    return NextResponse.json({ success: true, client: dealForViewer(client, authResult.session) })
  } catch (error) {
    console.error("Error updating client:", error)
    return NextResponse.json(
      { error: "Failed to update client" },
      { status: 500 }
    )
  }
}

// DELETE - Delete a client or a deal. Full admins delete either; whoever created a deal may delete that deal (founder,
// 2026-12-27, as with tasks). Being assigned a deal, or sharing its creator's name, is not enough.
export async function DELETE(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const { searchParams } = new URL(request.url)
    const id = searchParams.get("id")

    if (!id) {
      return NextResponse.json(
        { error: "Client ID is required" },
        { status: 400 }
      )
    }

    if (!(await hasFullAdmin(authResult.session))) {
      const deal = await getClientById(id)
      if (!deal?.is_opportunity || !isDealCreator(authResult.session, deal)) {
        return NextResponse.json(
          { error: "Only a full admin, or the person who created a deal, can delete it." },
          { status: 403 }
        )
      }
    }

    // Refused while tasks, opportunities, a converted lead or core-model records still point at the client (M13):
    // no cascade, nothing else is touched.
    const result = await deleteClient(id)
    if (!result.deleted) {
      return NextResponse.json(
        { error: clientDeleteRefusal(result.dependents), code: "client_referenced", dependents: result.dependents },
        { status: 409 }
      )
    }

    return NextResponse.json({ success: true, message: "Client deleted" })
  } catch (error) {
    console.error("Error deleting client:", error)
    return NextResponse.json(
      { error: "Failed to delete client" },
      { status: 500 }
    )
  }
}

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
import { amountsScope, clientForViewer, clientSaveFor, clientsForViewer } from "@/lib/deal-amounts"
import { dealViewerOf, mayGiveDeal, maySeeDeal, type DealViewer } from "@/lib/deal-owners"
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

// A deal is there for the founder, whoever created it and whoever it is assigned to (lib/deal-owners.ts, TSK-179). For
// anyone else it is left out of a list and "not found" by id, and so are its changes. Every answer below passes through
// lib/deal-amounts.ts. `amounts_scope` tells the page whether the deals it was sent are "all" of them or the reader's
// "own", so it can label a total it makes from them.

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

    const viewer = dealViewerOf(authResult.session)
    const amounts_scope = amountsScope(viewer)
    const { searchParams } = new URL(request.url)
    const status = searchParams.get("status")
    const id = searchParams.get("id")

    // Get single client by ID
    if (id) {
      const stored = await getClientById(id)
      const client = stored && clientForViewer(stored, viewer)
      if (!client) {
        return NextResponse.json(
          { error: "Client not found" },
          { status: 404 }
        )
      }
      return NextResponse.json({ success: true, client, amounts_scope })
    }

    // Get clients by status filter
    if (status && status !== "all") {
      const clients = await getClientsByStatus(status)
      return NextResponse.json({ success: true, clients: clientsForViewer(clients, viewer), amounts_scope })
    }

    // Get all clients. ?fresh=1 skips the 30s list cache: that cache lives in
    // one server instance's memory, so the instance that served a save clears
    // it but another instance can still answer the reload after the save with
    // the pre-save record. The page asks for a fresh read right after a write.
    const fresh = searchParams.get("fresh") === "1"
    // Contacts moved to the Lookup are left out (TSK-117); ?id= still opens one.
    const clients = await withoutLookupRows(await getClients(fresh ? { fresh: true } : undefined))
    return NextResponse.json({ success: true, clients: clientsForViewer(clients, viewer), amounts_scope })
  } catch (error) {
    console.error("Error fetching clients:", error)
    return NextResponse.json(
      { error: "Failed to fetch clients" },
      { status: 500 }
    )
  }
}

/** The client a deal is linked to: a client record this person may see, by id. Null for anything else, another deal included. */
async function linkableClient(id: unknown, viewer: DealViewer): Promise<string | null> {
  const stored = typeof id === "string" && !id.includes("/") ? await getClientById(id) : null
  const client = stored && clientForViewer(stored, viewer)
  return client && !client.is_opportunity ? client.id : null
}

// POST - Create a new client or a deal. A deal may name the client it is for (`client_id`, TSK-181).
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

    const viewer = dealViewerOf(authResult.session)
    const clientId = body.is_opportunity && body.client_id ? await linkableClient(body.client_id, viewer) : undefined
    if (clientId === null) {
      return NextResponse.json({ error: "That client was not found. Choose it again from the list." }, { status: 404 })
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
      ...(clientId ? { client_id: clientId } : {}),
    }, authResult.session.email)

    // Whoever creates a deal is its creator on record, so they are sent it back, here and afterwards. A session under the
    // founder's address that is not verified as his is told only that it was saved.
    return NextResponse.json({ success: true, client: clientForViewer(client, viewer) ?? { id: client.id } }, { status: 201 })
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

    // What this person may change, and what is left out of their save (lib/deal-amounts.ts clientSaveFor). A deal that is
    // not theirs answers as one that does not exist.
    const viewer = dealViewerOf(authResult.session)
    const save = clientSaveFor(sent, viewer, before)
    if ("error" in save) return NextResponse.json({ error: save.error }, { status: save.status })

    // Another client for a deal is checked as on a new one; an empty one takes the link off. The link it has is not sent
    // again, so a deal whose client is gone still saves, and an account is never given one.
    const updates = save.updates
    if (updates.client_id !== undefined) {
      if (!(updates.is_opportunity ?? before?.is_opportunity) || updates.client_id === before?.client_id) delete updates.client_id
      else if (!updates.client_id) updates.client_id = null
      else if (!(await linkableClient(updates.client_id, viewer))) {
        return NextResponse.json({ error: "That client was not found. Choose it again from the list." }, { status: 404 })
      }
    }

    const client = await updateClient(id, updates)

    // Fire-and-forget GA4 server-side event when an opportunity transitions to closed_won: the highest-value event in
    // the whole system, tying revenue back to the original acquisition source. Shared with the Ask panel's Confirm.
    afterClientUpdate(before, client)

    return NextResponse.json({ success: true, client: clientForViewer(client, viewer) ?? { id: client.id } })
  } catch (error) {
    console.error("Error updating client:", error)
    return NextResponse.json(
      { error: "Failed to update client" },
      { status: 500 }
    )
  }
}

// DELETE - Delete a client or a deal. A deal is deleted by the founder or whoever created it: a full admin does not see
// other people's deals, and being assigned one is not enough (TSK-179). A plain client account is a full admin's, as before.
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

    const viewer = dealViewerOf(authResult.session)
    const stored = await getClientById(id)
    if (!stored || (stored.is_opportunity && !maySeeDeal(viewer, stored))) {
      return NextResponse.json(
        { error: "Client not found" },
        { status: 404 }
      )
    }
    if (stored.is_opportunity ? !mayGiveDeal(viewer, stored) : !(await hasFullAdmin(authResult.session))) {
      return NextResponse.json(
        { error: stored.is_opportunity ? "Only the founder, or whoever created this deal, can delete it." : "Only a full admin can delete a client." },
        { status: 403 }
      )
    }

    // Refused while tasks, opportunities, a converted lead or core-model records still point at the client (M13):
    // no cascade, nothing else is touched. The refusal counts only what this person may see.
    const result = await deleteClient(id, (child) => clientForViewer(child, viewer) !== null)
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

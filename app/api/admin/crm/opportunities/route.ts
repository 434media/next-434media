import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin } from "@/lib/auth"
import { amountsScope, dealsForViewer, pipelineForViewer } from "@/lib/deal-amounts"
import { dealViewerOf, maySeeDeal } from "@/lib/deal-owners"
import {
  getOpportunities,
  getOpportunityById,
  getOpportunitiesByStage,
  getOpportunitiesByClient,
  getPipelineView,
} from "@/lib/firestore-crm"

// This route is READ-ONLY. Opportunities are created/updated/deleted through
// /api/admin/crm/clients (they live in crm_clients with is_opportunity=true);
// the legacy write handlers + crm_opportunities collection were retired.
import type { OpportunityStage } from "@/types/crm-types"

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

// GET - Fetch opportunities with optional filters. Each person is sent the deals they created or are assigned, with a
// column's total made from those, and the founder every deal (lib/deal-owners.ts, TSK-179).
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
    const { searchParams } = new URL(request.url)
    const id = searchParams.get("id")
    const stage = searchParams.get("stage") as OpportunityStage | null
    const clientId = searchParams.get("client_id")
    const view = searchParams.get("view") // "pipeline" for pipeline view

    // Get single opportunity by ID
    if (id) {
      const opportunity = await getOpportunityById(id)
      if (!opportunity || !maySeeDeal(viewer, opportunity)) {
        return NextResponse.json(
          { error: "Opportunity not found" },
          { status: 404 }
        )
      }
      return NextResponse.json({ success: true, opportunity })
    }

    // Get pipeline view
    if (view === "pipeline") {
      const pipeline = await getPipelineView()
      return NextResponse.json({ success: true, pipeline: pipelineForViewer(pipeline, viewer), amounts_scope: amountsScope(viewer) })
    }

    // Get opportunities by stage
    if (stage) {
      const opportunities = await getOpportunitiesByStage(stage)
      return NextResponse.json({ success: true, opportunities: dealsForViewer(opportunities, viewer) })
    }

    // Get opportunities by client
    if (clientId) {
      const opportunities = await getOpportunitiesByClient(clientId)
      return NextResponse.json({ success: true, opportunities: dealsForViewer(opportunities, viewer) })
    }

    // Get all opportunities
    const opportunities = await getOpportunities()
    return NextResponse.json({ success: true, opportunities: dealsForViewer(opportunities, viewer) })
  } catch (error) {
    console.error("Error fetching opportunities:", error)
    return NextResponse.json(
      { error: "Failed to fetch opportunities" },
      { status: 500 }
    )
  }
}

import { NextResponse } from "next/server"
import { getTravelAccess } from "@/lib/travel/auth"
import { loadTravelItinerary } from "@/lib/travel/itinerary"
import { getTravelProject } from "@/lib/firestore-travel-projects"

export const dynamic = "force-dynamic"

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ project: string; traveler: string }> },
) {
  const { project: projectSlug, traveler: travelerSlug } = await params
  const config = await getTravelProject(projectSlug, travelerSlug)
  if (!config) return NextResponse.json({ error: "not_found" }, { status: 404 })
  const viewer = await getTravelAccess(projectSlug, travelerSlug)
  if (!viewer) return NextResponse.json({ error: "unauthorized" }, { status: 401 })

  try {
    const payload = await loadTravelItinerary(config.project, travelerSlug)
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    console.error("[travel] itinerary sync failed", error)
    return NextResponse.json({ error: "sync_failed" }, { status: 502 })
  }
}

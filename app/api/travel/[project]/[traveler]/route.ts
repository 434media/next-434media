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
    const payload = await loadTravelItinerary(projectSlug, travelerSlug)
    if (!payload) return NextResponse.json({ error: "not_found" }, { status: 404 })
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    console.error("[travel] itinerary read failed", error)
    return NextResponse.json({ error: "read_failed" }, { status: 502 })
  }
}

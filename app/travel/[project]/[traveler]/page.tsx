import type { Metadata } from "next"
import { notFound, redirect } from "next/navigation"
import { loadTravelItinerary } from "@/lib/travel/itinerary"
import { canReadEditorNotes, getTravelAccess } from "@/lib/travel/auth"
import { getTravelProject } from "@/lib/firestore-travel-projects"
import TravelItinerary from "@/components/travel/TravelItinerary"

export const dynamic = "force-dynamic"

/**
 * A link preview is rendered by services the recipient does not control, and is
 * often cached past the page's own access rules. So the card names the purpose
 * and nothing else: no client, no traveller, no dates. Defining openGraph and
 * twitter here also replaces the site-wide brand card, since metadata merges
 * shallowly and a nested segment overwrites what an ancestor defined.
 */
const CARD_TITLE = "Production travel itinerary"
const CARD_DESCRIPTION = "Access required. Sign in to view."

export const metadata: Metadata = {
  title: CARD_TITLE,
  description: CARD_DESCRIPTION,
  robots: { index: false, follow: false, nocache: true },
  openGraph: { type: "website", title: CARD_TITLE, description: CARD_DESCRIPTION },
  twitter: { card: "summary_large_image", title: CARD_TITLE, description: CARD_DESCRIPTION },
}

export default async function TravelPage({
  params,
}: {
  params: Promise<{ project: string; traveler: string }>
}) {
  const { project: projectSlug, traveler: travelerSlug } = await params
  const config = await getTravelProject(projectSlug, travelerSlug)
  if (!config) notFound()
  const viewer = await getTravelAccess(projectSlug, travelerSlug)
  if (!viewer) {
    redirect(`/travel/sign-in?next=${encodeURIComponent(`/travel/${projectSlug}/${travelerSlug}`)}`)
  }
  // Editor notes are stripped on the server for a viewer, not only hidden in the component (lib/travel/editor-notes.ts).
  const readsNotes = canReadEditorNotes(viewer)
  const itinerary = await loadTravelItinerary(projectSlug, travelerSlug, readsNotes)
  if (!itinerary) notFound()
  return (
    <TravelItinerary
      initialItinerary={itinerary}
      canReadEditorNotes={readsNotes}
      project={{
        client: config.project.client,
        purpose: config.project.purpose,
        year: config.project.year,
        startDate: config.project.startDate,
        endDate: config.project.endDate,
      }}
      traveler={{
        name: config.traveler.name,
        displayName: config.traveler.displayName,
        routeStops: [...config.traveler.routeStops],
      }}
    />
  )
}

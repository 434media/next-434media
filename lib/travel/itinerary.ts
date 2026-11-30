import "server-only"
import { getFrozenItinerary } from "../firestore-travel-itineraries"
import type { TravelItineraryPayload } from "./types"

/**
 * The itinerary a travel page renders: the project's itinerary in Firestore
 * (lib/firestore-travel-itineraries.ts), or null when it has none. Firestore is the only source; the Airtable path was
 * removed once the one finished trip it served was frozen (security log TRV-1).
 */
export async function loadTravelItinerary(projectSlug: string, travelerSlug: string): Promise<TravelItineraryPayload | null> {
  const frozen = await getFrozenItinerary(projectSlug)
  if (!frozen) return null
  return { projectSlug: frozen.projectSlug, travelerSlug, syncedAt: frozen.frozenAt, frozenAt: frozen.frozenAt, days: frozen.days }
}

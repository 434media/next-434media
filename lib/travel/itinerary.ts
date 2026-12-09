import "server-only"
import { getFrozenItinerary } from "../firestore-travel-itineraries"
import { itineraryForReader } from "./editor-notes"
import type { TravelItineraryPayload } from "./types"

/**
 * The itinerary a travel page renders: the project's itinerary in Firestore
 * (lib/firestore-travel-itineraries.ts), or null when it has none. Firestore is the only source; the Airtable path was
 * removed once the one finished trip it served was frozen (security log TRV-1).
 *
 * `canReadEditorNotes` is required (lib/travel/auth.ts canReadEditorNotes for the viewer): a reader who may not see the
 * editor notes gets the itinerary without them (lib/travel/editor-notes.ts), so no caller can forget to strip them.
 */
export async function loadTravelItinerary(
  projectSlug: string,
  travelerSlug: string,
  canReadEditorNotes: boolean,
): Promise<TravelItineraryPayload | null> {
  const frozen = await getFrozenItinerary(projectSlug)
  if (!frozen) return null
  return itineraryForReader(
    { projectSlug: frozen.projectSlug, travelerSlug, syncedAt: frozen.frozenAt, frozenAt: frozen.frozenAt, days: frozen.days },
    canReadEditorNotes,
  )
}

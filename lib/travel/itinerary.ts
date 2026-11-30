import "server-only"
import { getTravelItinerary } from "./airtable"
import { freezeItineraryIfAbsent, getFrozenItinerary, itineraryCounts } from "../firestore-travel-itineraries"
import type { TravelProject } from "../firestore-travel-projects"
import type { TravelItineraryPayload } from "./types"

/**
 * The itinerary a travel page renders.
 *
 * A frozen itinerary in Firestore (lib/firestore-travel-itineraries.ts) wins. Until a project has one, the rows are
 * read live from Airtable, as before; and once the project's last day has passed, that read is frozen, once, so the
 * finished trip stops depending on Airtable and the Airtable path can be removed (security log TRV-1).
 */
export async function loadTravelItinerary(
  project: Pick<TravelProject, "slug" | "startDate" | "endDate" | "airtableBaseId">,
  travelerSlug: string,
  now: Date = new Date(),
): Promise<TravelItineraryPayload> {
  const frozen = await getFrozenItinerary(project.slug)
  if (frozen) return frozenPayload(frozen, travelerSlug)

  const live = await getTravelItinerary({
    baseId: project.airtableBaseId,
    projectSlug: project.slug,
    travelerSlug,
    startDate: project.startDate,
    endDate: project.endDate,
  })
  // An empty read is never frozen: it would replace a trip with nothing, for good.
  if (!tripIsOver(project.endDate, now) || live.days.length === 0) return live

  const { created, frozen: stored } = await freezeItineraryIfAbsent({ projectSlug: project.slug, source: "airtable", days: live.days, now })
  console.info("[travel] itinerary frozen", { project: project.slug, created, ...itineraryCounts(stored.days) })
  return frozenPayload(stored, travelerSlug)
}

function frozenPayload(
  frozen: { projectSlug: string; frozenAt: string; days: TravelItineraryPayload["days"] },
  travelerSlug: string,
): TravelItineraryPayload {
  return { projectSlug: frozen.projectSlug, travelerSlug, syncedAt: frozen.frozenAt, frozenAt: frozen.frozenAt, days: frozen.days }
}

/** True once the project's end date has passed where 434 is (America/Chicago). A missing or malformed date is never over. */
export function tripIsOver(endDate: string, now: Date = new Date()): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return false
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
  return today > endDate
}

import type { TravelItineraryPayload } from "./types"

/**
 * Editor notes leave the server only for a reader who may see them (Process Log 22.6, decision 5: "gated by role at the
 * page, the component and the endpoint — not hidden in the UI"; review 2026-12-09, H3). For anyone else, a client or a
 * partner provisioned as a viewer, every shoot's notes are emptied here, before the itinerary reaches the page's props
 * or the API's JSON, so dev tools and a direct call show nothing either. Pure, so it is tested offline.
 */
export function itineraryForReader(payload: TravelItineraryPayload, canReadEditorNotes: boolean): TravelItineraryPayload {
  if (canReadEditorNotes) return payload
  return {
    ...payload,
    days: payload.days.map((day) => ({
      ...day,
      events: day.events.map((event) => (event.kind === "shoot" ? { ...event, editorNotes: [] } : event)),
    })),
  }
}

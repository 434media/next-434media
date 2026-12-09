import type { TravelViewer } from "./auth"

/**
 * Re-checks a travel portal session against `travel_access` on every request (review 2026-12-09, M7; the ADM-3 / SW-8
 * precedent: the stored record decides, not the cookie). The cookie only says who signed in and for which page; whether
 * they may still read it, and in which role, is read fresh each time. A record that is gone or deactivated refuses the
 * next request, and a role changed from traveller to viewer takes the editor notes away at once. A read that fails
 * refuses too.
 *
 * Pure: the lookup is injected (lib/travel/auth.ts passes authorizeTravelViewer), so the test runs it in memory.
 */
export type TravelAccessLookup = (
  email: string,
  projectSlug: string,
  travelerSlug: string,
) => Promise<Omit<TravelViewer, "source"> | null>

export async function recheckTravelViewer(
  cookieViewer: Pick<TravelViewer, "email" | "projectSlug" | "travelerSlug">,
  lookup: TravelAccessLookup,
): Promise<TravelViewer | null> {
  let current: Omit<TravelViewer, "source"> | null
  try {
    current = await lookup(cookieViewer.email, cookieViewer.projectSlug, cookieViewer.travelerSlug)
  } catch (err) {
    console.error("[travel] access re-check failed; refusing:", err instanceof Error ? err.name : "unknown")
    return null
  }
  if (!current) return null
  // The record's name and role are current; the cookie's are not used.
  return { ...current, source: "viewer" }
}

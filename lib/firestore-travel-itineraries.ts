import { getDb } from "./firebase-admin"
import { CRM_COLLECTIONS } from "../types/crm-types"
import { isAlreadyExists } from "./firestore-event-role-overlays"
import type {
  EditorNote,
  FlightEvent,
  HotelEvent,
  ShootEvent,
  TravelDay,
  TravelEvent,
} from "./travel/types"

/**
 * A finished project's itinerary, frozen: `travel_projects/<project-slug>/itinerary/final`.
 *
 * It sits under the project's own record rather than in a collection of its own, and apart from the project fields, so
 * the sign-in page and the link card, which read the project, never load the itinerary. The days are stored exactly as
 * the page renders them (the TravelDay shape in lib/travel/types.ts, times already resolved to the place they happen),
 * so a frozen page and the live page it replaced render the same.
 *
 * Written once, never overwritten: the freeze is a create, so a second write is a no-op. A named person's flights,
 * hotels and contacts are personal data, so this lives in the database behind the travel gate, never in this public
 * repository; only counts are logged.
 */

const PARENT = CRM_COLLECTIONS.TRAVEL_PROJECTS
export const ITINERARY_SUBCOLLECTION = "itinerary"
export const FINAL_ITINERARY_ID = "final"
const CACHE_TTL = 30 * 1000
const SLUG = /^[a-z0-9-]{1,64}$/

export interface FrozenItinerary {
  projectSlug: string
  /** When the itinerary was frozen (ISO). */
  frozenAt: string
  /** Where the rows came from, e.g. "airtable" for the trip frozen before that path was removed. */
  source: string
  days: TravelDay[]
}

const cache = new Map<string, { data: FrozenItinerary; ts: number }>()

export function invalidateTravelItinerariesCache(): void {
  cache.clear()
}

function toIsoString(value: unknown): string {
  if (!value) return ""
  if (typeof value === "string") return value
  if (value instanceof Date) return value.toISOString()
  if (typeof value === "object" && value !== null && "toDate" in value && typeof (value as { toDate: unknown }).toDate === "function") {
    return (value as { toDate: () => Date }).toDate().toISOString()
  }
  return ""
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

function normalizeNote(raw: unknown): EditorNote | null {
  const r = obj(raw)
  if (!str(r.id)) return null
  return { id: str(r.id), body: str(r.body), author: str(r.author), createdAt: str(r.createdAt) }
}

function normalizeEvent(raw: unknown): TravelEvent | null {
  const r = obj(raw)
  const id = str(r.id)
  if (!id) return null
  if (r.kind === "flight") {
    const event: FlightEvent = {
      id,
      kind: "flight",
      departureAt: str(r.departureAt),
      arrivalAt: str(r.arrivalAt),
      origin: str(r.origin),
      destination: str(r.destination),
      carrier: str(r.carrier),
      flightNumbers: str(r.flightNumbers),
      confirmation: str(r.confirmation),
      bookingReference: str(r.bookingReference),
      connection: str(r.connection),
      amexBooking: str(r.amexBooking),
      checkedBag: str(r.checkedBag),
      notes: str(r.notes),
    }
    return event
  }
  if (r.kind === "hotel") {
    const event: HotelEvent = {
      id,
      kind: "hotel",
      checkInAt: str(r.checkInAt),
      checkOutAt: str(r.checkOutAt),
      name: str(r.name),
      address: str(r.address),
      confirmation: str(r.confirmation),
      bookingReference: str(r.bookingReference),
      roomType: str(r.roomType),
      reservationUnder: str(r.reservationUnder),
      authorizedGuest: str(r.authorizedGuest),
      notes: str(r.notes),
    }
    return event
  }
  if (r.kind === "shoot") {
    const event: ShootEvent = {
      id,
      intakeId: str(r.intakeId) || id,
      kind: "shoot",
      company: str(r.company),
      startAt: str(r.startAt),
      endAt: str(r.endAt),
      location: str(r.location),
      mapUrl: str(r.mapUrl),
      contactName: str(r.contactName),
      contactPhone: str(r.contactPhone),
      intervieweeName: str(r.intervieweeName),
      intervieweeLinkedIn: str(r.intervieweeLinkedIn),
      questions: Array.isArray(r.questions) ? r.questions.filter((q): q is string => typeof q === "string") : [],
      editorNotes: Array.isArray(r.editorNotes) ? r.editorNotes.map(normalizeNote).filter((n): n is EditorNote => !!n) : [],
    }
    return event
  }
  return null
}

function normalizeDay(raw: unknown): TravelDay | null {
  const r = obj(raw)
  if (!str(r.id) || !str(r.date)) return null
  return {
    id: str(r.id),
    date: str(r.date),
    dayType: str(r.dayType),
    events: Array.isArray(r.events) ? r.events.map(normalizeEvent).filter((e): e is TravelEvent => !!e) : [],
  }
}

export function normalizeFrozenItinerary(projectSlug: string, raw: FirebaseFirestore.DocumentData): FrozenItinerary {
  return {
    projectSlug,
    frozenAt: toIsoString(raw.frozenAt),
    source: str(raw.source),
    days: Array.isArray(raw.days) ? raw.days.map(normalizeDay).filter((d): d is TravelDay => !!d) : [],
  }
}

function itineraryRef(db: FirebaseFirestore.Firestore, projectSlug: string) {
  return db.collection(PARENT).doc(projectSlug).collection(ITINERARY_SUBCOLLECTION).doc(FINAL_ITINERARY_ID)
}

/** The frozen itinerary, or null when the project has none (or the slug is not a plain slug). Misses are not cached. */
export async function getFrozenItinerary(
  projectSlug: string,
  db: FirebaseFirestore.Firestore = getDb(),
): Promise<FrozenItinerary | null> {
  if (!SLUG.test(projectSlug)) return null
  const hit = cache.get(projectSlug)
  if (hit && Date.now() - hit.ts < CACHE_TTL) return hit.data
  const snap = await itineraryRef(db, projectSlug).get()
  if (!snap.exists) return null
  const data = normalizeFrozenItinerary(projectSlug, snap.data() || {})
  cache.set(projectSlug, { data, ts: Date.now() })
  return data
}

/** Counts only, for logs: a frozen itinerary is personal data. */
export function itineraryCounts(days: TravelDay[]) {
  const events = days.flatMap((d) => d.events)
  return {
    days: days.length,
    flights: events.filter((e) => e.kind === "flight").length,
    hotels: events.filter((e) => e.kind === "hotel").length,
    shoots: events.filter((e) => e.kind === "shoot").length,
    editorNotes: events.reduce((n, e) => n + (e.kind === "shoot" ? e.editorNotes.length : 0), 0),
  }
}

/**
 * Freeze a project's itinerary if it has not been frozen; never overwrite. The days are normalized before the write,
 * so what is stored is exactly what a read returns.
 */
export async function freezeItineraryIfAbsent(
  input: { projectSlug: string; source: string; days: TravelDay[]; now?: Date },
  db: FirebaseFirestore.Firestore = getDb(),
): Promise<{ created: boolean; frozen: FrozenItinerary }> {
  if (!SLUG.test(input.projectSlug)) throw new Error(`not a travel project slug: ${input.projectSlug}`)
  const frozen = normalizeFrozenItinerary(input.projectSlug, {
    frozenAt: (input.now ?? new Date()).toISOString(),
    source: input.source,
    days: input.days,
  })
  try {
    // Firestore rejects undefined; the normalized shape has none, and the round trip makes sure of it.
    await itineraryRef(db, input.projectSlug).create(JSON.parse(JSON.stringify({
      frozenAt: frozen.frozenAt,
      source: frozen.source,
      days: frozen.days,
    })))
    return { created: true, frozen }
  } catch (error) {
    if (isAlreadyExists(error)) {
      invalidateTravelItinerariesCache()
      const existing = await getFrozenItinerary(input.projectSlug, db)
      if (existing) return { created: false, frozen: existing }
    }
    throw error
  } finally {
    invalidateTravelItinerariesCache()
  }
}

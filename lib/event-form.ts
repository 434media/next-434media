import type { Event } from "../types/event-types"

/**
 * Between the events form (/admin/events) and the stored event, for both sites it manages (the `events` and
 * `events_aims` collections). One place, so the form never shows a field that does not save, and an edit writes the
 * same fields a new event does. Pure: no database, no request.
 */

type Category = NonNullable<Event["category"]>

// The form's ten categories, and the five that are stored.
const STORED_CATEGORY: Record<string, Category> = {
  conference: "conference",
  workshop: "workshop",
  meetup: "meetup",
  networking: "networking",
  webinar: "workshop",
  hackathon: "workshop",
  social: "networking",
  panel: "conference",
  "launch party": "networking",
  other: "other",
}

/** The stored category for a form choice. An edit sends back what the list gave it, so a stored value maps to itself. */
export function storedCategory(value: unknown): Category {
  return STORED_CATEGORY[String(value ?? "").trim().toLowerCase()] ?? "other"
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

/** What is wrong with a submitted event, or null. An edit is checked only for what it sends. */
export function eventFormError(body: Record<string, unknown>, isNew: boolean): string | null {
  const missing = (key: string) => (isNew || body[key] !== undefined) && !text(body[key])
  if (missing("title")) return "Title is required"
  if (missing("start_date")) return "Start date is required"
  if (missing("location")) return "Location is required"
  if (text(body.end_date) && text(body.start_date) && text(body.end_date) < text(body.start_date))
    return "The end date is before the start date"
  return null
}

/**
 * The stored fields for what the form sent: only the fields it sent, so an edit never blanks one it left out. A field
 * the person cleared is stored as "", which reads back as not set.
 */
export function storedEventFields(body: Record<string, unknown>, defaultOrganizer = ""): Partial<Event> {
  const out: Partial<Event> = {}
  if (body.title !== undefined) out.title = text(body.title)
  if (body.description !== undefined) out.description = text(body.description)
  if (body.start_date !== undefined) out.date = text(body.start_date)
  if (body.end_date !== undefined) out.end_date = text(body.end_date)
  if (body.start_time !== undefined) out.time = text(body.start_time)
  if (body.end_time !== undefined) out.end_time = text(body.end_time)
  if (body.location !== undefined) out.location = text(body.location)
  if (body.venue_name !== undefined) out.venue_name = text(body.venue_name)
  if (body.venue_address !== undefined) out.venue_address = text(body.venue_address)
  if (body.organizer !== undefined) out.organizer = text(body.organizer) || defaultOrganizer
  if (body.category !== undefined) out.category = storedCategory(body.category)
  if (body.image_url !== undefined) out.image = text(body.image_url)
  if (body.event_url !== undefined) out.url = text(body.event_url)
  if (body.is_virtual !== undefined) out.is_virtual = body.is_virtual === true
  if (body.status !== undefined) {
    out.isPast = body.status === "past"
    out.cancelled = body.status === "cancelled"
  }
  if (body.is_free) out.price = "Free"
  else if (body.is_free !== undefined || body.price !== undefined) out.price = text(body.price)
  return out
}

/** A stored event as the events page reads it. The category carries the form's own label, so its menu shows it. */
export function eventForForm(event: Event, defaultOrganizer = "") {
  const category = event.category || "other"
  const place = event.location?.toLowerCase() ?? ""
  return {
    id: event.id,
    title: event.title,
    description: event.description || "",
    start_date: event.date,
    end_date: event.end_date || "",
    start_time: event.time || "",
    end_time: event.end_time || "",
    location: event.location || "",
    venue_name: event.venue_name || "",
    venue_address: event.venue_address || "",
    image_url: event.image || "",
    event_url: event.url || "",
    source: event.source || "manual",
    category: category[0].toUpperCase() + category.slice(1),
    organizer: event.organizer || defaultOrganizer,
    is_virtual: event.is_virtual ?? (place.includes("online") || place.includes("virtual")),
    is_free: !event.price || event.price === "Free",
    price: event.price || "",
    status: event.cancelled ? "cancelled" : event.isPast ? "past" : "upcoming",
    created_at: event.created_at || new Date().toISOString(),
    updated_at: event.updated_at || new Date().toISOString(),
  }
}

/** A YYYY-MM-DD date as that day where the reader is. `new Date("2027-03-04")` is midnight UTC: March 3 in San Antonio. */
export function eventDay(date: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date)
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(date)
}

/** Whether an event is over: its last day, by San Antonio's calendar, is before today. */
export function eventHasEnded(event: { date?: string; end_date?: string }, now = new Date()): boolean {
  const last = event.end_date || event.date
  return !!last && last < now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" })
}

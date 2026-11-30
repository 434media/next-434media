"use client"

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react"
import { X } from "lucide-react"
import type {
  FlightEvent,
  HotelEvent,
  ShootEvent,
  TravelEvent,
  TravelEventKind,
  TravelItineraryPayload,
} from "@/lib/travel/types"
import { cityFor, zoneFor, zoneSource } from "@/lib/travel/zones"
import styles from "./travel-itinerary.module.css"

type Filter = "all" | TravelEventKind | "open"

function time(value: string, location = "") {
  if (!value) return "Time pending"
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zoneFor(location),
    timeZoneName: "short",
  }).format(new Date(value))
}

/**
 * The sync stamp belongs to the reader, not to a place on the itinerary.
 * shortDate defaults its location to "", which zoneFor resolves to Pacific — so
 * a reader in Central saw yesterday's date between midnight and 2 AM. This
 * formats in whatever zone the browser is in, and carries the time, because
 * "Sep 26" cannot tell you whether the page went stale an hour ago.
 */
function syncedLabel(value: string) {
  if (!value) return ""
  const when = new Date(value)
  if (Number.isNaN(when.getTime())) return ""
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(when)
}

/** The day a frozen itinerary was made final, in the reader's own zone. */
function frozenLabel(value: string) {
  const when = new Date(value)
  if (Number.isNaN(when.getTime())) return ""
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(when)
}

function shortDate(value: string, location = "") {
  if (!value) return "Date pending"
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  const parsed = isDateOnly ? new Date(`${value}T12:00:00Z`) : new Date(value)
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: isDateOnly ? "UTC" : zoneFor(location),
  }).format(parsed)
}

function dayParts(date: string) {
  const value = new Date(`${date}T12:00:00Z`)
  return {
    dow: value.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
    day: value.getUTCDate(),
    month: value.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }),
  }
}

/**
 * The hotel names the guest in full; the itinerary calls him what he goes by.
 * Initials of a full name can read as nobody the guest would recognise — so the roster's
 * display name wins when the names match, and an unrecognised guest is shown as
 * the hotel wrote them rather than quietly renamed.
 */
function guestLabel(authorizedGuest: string, traveler: { name: string; displayName: string }) {
  const same = authorizedGuest.trim().toLowerCase() === traveler.name.trim().toLowerCase()
  return same ? traveler.displayName : authorizedGuest
}

function eventStart(event: TravelEvent) {
  if (event.kind === "flight") return event.departureAt
  if (event.kind === "hotel") return event.checkInAt
  return event.startAt
}

function eventTitle(event: TravelEvent) {
  if (event.kind === "flight") {
    // The card is where the routing belongs: MCW → ORD → EWR.
    const via = event.connection.split("·")[0].trim()
    const hops = [event.origin || "Airport", via, event.destination || "Destination"].filter(Boolean)
    return hops.join(" → ")
  }
  if (event.kind === "hotel") return event.name || "Hotel"
  return event.company
}

function eventSubtitle(event: TravelEvent) {
  if (event.kind === "flight") {
    return [event.carrier, event.flightNumbers, event.arrivalAt ? `arrives ${time(event.arrivalAt, event.destination)}` : ""]
      .filter(Boolean)
      .join(" · ")
  }
  if (event.kind === "hotel") return event.address
  return event.location
}

function mapHref(destination: string) {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`
}

function phoneHref(phone: string) {
  return `tel:${phone.replace(/[^+\d]/g, "")}`
}

function dayPlace(events: TravelEvent[], dayType: string) {
  const flight = events.find((event): event is FlightEvent => event.kind === "flight")
  // The day is named by where the traveller wakes and sleeps — cities, not codes.
  if (flight) return `${cityFor(flight.origin) || "Travel"} → ${cityFor(flight.destination) || "Next stop"}`
  const shoot = events.find((event): event is ShootEvent => event.kind === "shoot")
  if (shoot) return shoot.location.split(",").slice(-2, -1)[0]?.trim() || shoot.company
  const hotel = events.find((event): event is HotelEvent => event.kind === "hotel")
  if (hotel) return hotel.name
  return /off/i.test(dayType) ? "Rest / reset" : "Open itinerary"
}

function badge(dayType: string, events: TravelEvent[]) {
  if (/off/i.test(dayType)) return { label: "Home", className: styles.badgeOff }
  const hasShoot = events.some((event) => event.kind === "shoot")
  const hasFlight = events.some((event) => event.kind === "flight")
  if (hasShoot && hasFlight) return { label: "Shoot + travel", className: styles.badgeBoth }
  if (hasShoot) return { label: "Filming", className: styles.badgeShoot }
  return { label: "Travel", className: styles.badgeTravel }
}

function FlightDetails({ event }: { event: FlightEvent }) {
  return (
    <>
      <div className={styles.detailGrid}>
        <div><span>Departs</span><strong>{event.origin || "Airport pending"} · {time(event.departureAt, event.origin)}</strong></div>
        <div><span>Arrives</span><strong>{event.destination || "Airport pending"} · {time(event.arrivalAt, event.destination)}</strong></div>
        {/* The flight numbers already read in the card's subtitle; the connection does not. */}
        {event.connection && <div><span>Connection</span><strong>{event.connection}</strong></div>}
        {event.confirmation && <div><span>Confirmation</span><strong>{event.confirmation}</strong></div>}
        {(event.amexBooking || event.bookingReference) && <div><span>Amex booking</span><strong>{event.amexBooking || event.bookingReference}</strong></div>}
        {event.checkedBag && <div><span>Checked bag</span><strong>{event.checkedBag}</strong></div>}
      </div>
      {event.origin && <div className={styles.actions}><a href={mapHref(`${event.origin} airport`)} target="_blank" rel="noreferrer">Directions to {event.origin}</a></div>}
    </>
  )
}

function HotelDetails({ event, traveler }: { event: HotelEvent; traveler: { name: string; displayName: string } }) {
  return (
    <>
      <div className={styles.detailGrid}>
        <div><span>Check-in</span><strong>{shortDate(event.checkInAt, event.address)} · {time(event.checkInAt, event.address)}</strong></div>
        <div><span>Check-out</span><strong>{shortDate(event.checkOutAt, event.address)} · {time(event.checkOutAt, event.address)}</strong></div>
        {event.confirmation && <div><span>Confirmation</span><strong>{event.confirmation}</strong></div>}
        {event.roomType && <div><span>Room</span><strong>{event.roomType}</strong></div>}
        {event.reservationUnder && <div><span>Reservation</span><strong>{event.reservationUnder}</strong></div>}
        {event.authorizedGuest && <div><span>Guest status</span><strong>{guestLabel(event.authorizedGuest, traveler)} authorized</strong></div>}
        {event.bookingReference && <div><span>Amex booking</span><strong>{event.bookingReference}</strong></div>}
      </div>
      {event.address && <div className={styles.actions}><a href={mapHref(event.address)} target="_blank" rel="noreferrer">Directions</a></div>}
    </>
  )
}

function ShootDetails({ event, onAddNote, showNotes, final }: { event: ShootEvent; onAddNote: (event: ShootEvent) => void; showNotes: boolean; final: boolean }) {
  const directions = event.mapUrl || (event.location ? mapHref(event.location) : "")
  return (
    <>
      <div className={styles.shootMeta}>
        <div className={styles.infoRow}>
          <div><span>Filming location</span><strong>{event.location || "Not confirmed"}</strong></div>
          {directions && <a href={directions} target="_blank" rel="noreferrer">Directions</a>}
        </div>
        <div className={styles.infoRow}>
          <div><span>POC</span><strong>{event.contactName || "Not confirmed"}</strong></div>
          {event.contactPhone && <a href={phoneHref(event.contactPhone)}>Call</a>}
        </div>
      </div>
      <section className={styles.interview}>
        <div className={styles.interviewHead}>
          <div><span>Interview with</span><strong>{event.intervieweeName || "Not confirmed"}</strong></div>
          {event.intervieweeLinkedIn && <a href={event.intervieweeLinkedIn} target="_blank" rel="noreferrer">LinkedIn</a>}
        </div>
        {event.questions.length ? (
          <><h4>Interview questions</h4><ol>{event.questions.map((question) => <li key={question}>{question}</li>)}</ol></>
        ) : <p>Interview questions have not been added yet.</p>}
      </section>
      {showNotes && <section className={styles.editorNotes}>
        <div className={styles.editorNotesHead}>
          <strong>Editor notes{event.editorNotes.length ? ` (${event.editorNotes.length})` : ""}</strong>
          {!final && <button type="button" onClick={() => onAddNote(event)}>+ Editor note</button>}
        </div>
        {event.editorNotes.length ? (
          <div className={styles.editorNoteList}>{event.editorNotes.map((note) => (
            <article key={note.id}><span>{note.author} · {shortDate(note.createdAt)}</span><p>{note.body}</p></article>
          ))}</div>
        ) : <p className={styles.emptyNote}>No notes captured yet.</p>}
      </section>}
    </>
  )
}

export default function TravelItinerary({
  initialItinerary,
  project,
  traveler,
  canReadEditorNotes = false,
}: {
  initialItinerary: TravelItineraryPayload
  project: { client: string; purpose: string; year: number; startDate: string; endDate: string }
  canReadEditorNotes?: boolean
  traveler: { name: string; displayName: string; routeStops: Array<{ code: string; city: string; dates: string; home?: boolean }> }
}) {
  const [itinerary, setItinerary] = useState(initialItinerary)
  const [sync, setSync] = useState<"live" | "stale" | "signedOut">("live")
  const [filter, setFilter] = useState<Filter>("all")
  const [activeNote, setActiveNote] = useState<ShootEvent | null>(null)
  const [note, setNote] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  const endpoint = `/api/travel/${itinerary.projectSlug}/${itinerary.travelerSlug}`

  /**
   * A refresh that fails used to be swallowed: the header kept its green dot and
   * its old timestamp, so a page whose session expired overnight looked live and
   * was hours stale. Failure is now visible, and an expired session says so.
   */
  const refresh = useCallback(async () => {
    try {
      const response = await fetch(endpoint, { cache: "no-store" })
      if (response.ok) {
        setItinerary(await response.json())
        setSync("live")
        return
      }
      setSync(response.status === 401 || response.status === 403 ? "signedOut" : "stale")
    } catch {
      setSync("stale")
    }
  }, [endpoint])

  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 60_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const allEvents = useMemo(
    () => itinerary.days.flatMap((day) => day.events).sort((a, b) => eventStart(a).localeCompare(eventStart(b))),
    [itinerary],
  )
  const nextEvent = allEvents.find((event) => new Date(eventStart(event)).getTime() > Date.now())
  const nextEventDay = nextEvent
    ? itinerary.days.find((day) => day.events.some((event) => event.id === nextEvent.id))
    : undefined
  // A day with nothing in it is only worth showing when the emptiness is the
  // point — a home break or a buffer day is a plan. A travel day carrying no
  // flight, no hotel and no shoot is an unfilled row in Airtable, and printing
  // "This day remains open" for it tells the traveller nothing they can act on.
  const plannedDays = itinerary.days.filter(
    (day) => day.events.length > 0 || /off|home|rest|buffer/i.test(day.dayType),
  )

  // Four identical "rest and reset" cards say one thing four times. A run of
  // empty home days reads as a single block, the way the itinerary is spoken:
  // "October 1 to 4, home."
  const groupedDays = plannedDays.reduce<Array<{ day: (typeof plannedDays)[number]; through?: string }>>(
    (out, day) => {
      const last = out[out.length - 1]
      const restful = day.events.length === 0 && /off|home|rest|buffer/i.test(day.dayType)
      const lastRestful =
        last && last.day.events.length === 0 && /off|home|rest|buffer/i.test(last.day.dayType)
      if (restful && lastRestful) {
        last.through = day.date
        return out
      }
      out.push({ day })
      return out
    },
    [],
  )

  const visibleDays = groupedDays.filter(({ day }) => {
    if (filter === "all") return true
    if (filter === "open") return day.events.length === 0
    return day.events.some((event) => event.kind === filter)
  })

  async function saveNote(event: FormEvent) {
    event.preventDefault()
    if (!activeNote || !note.trim()) return
    setSaving(true)
    setError("")
    const response = await fetch(`${endpoint}/editor-notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intakeId: activeNote.intakeId, company: activeNote.company, note: note.trim() }),
    })
    if (!response.ok) {
      const result = await response.json().catch(() => ({}))
      setError(result.error || "The note could not be saved.")
      setSaving(false)
      return
    }
    setActiveNote(null)
    setNote("")
    await refresh()
    setSaving(false)
  }

  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <div className={styles.brand}>
          <span className={styles.badgeMark} aria-label="434 MEDIA">434</span>
          <div>
            <strong>{traveler.displayName} Travel</strong>
            <span className={styles.label}>{project.client} · {project.purpose}</span>
          </div>
        </div>
        <div className={`${styles.updated} ${sync === "live" ? "" : styles.updatedStale}`}>
          {sync === "signedOut" ? (
            <>
              <span className={styles.label}>Session expired</span>
              <a href={`/travel/sign-in?next=${encodeURIComponent(`/travel/${itinerary.projectSlug}/${itinerary.travelerSlug}`)}`}><strong>Sign in again</strong></a>
            </>
          ) : itinerary.frozenAt ? (
            <>
              <span className={styles.label}>Final</span>
              <strong>{frozenLabel(itinerary.frozenAt)}</strong>
            </>
          ) : (
            <>
              <span className={styles.label}>{sync === "live" ? "Updated" : "Last updated"}</span>
              <strong>{syncedLabel(itinerary.syncedAt)}</strong>
            </>
          )}
        </div>
      </header>

      <main>
        <section className={styles.hero}>
          <p className={`${styles.heroStrip} ${styles.label}`}>
            <span>Production travel</span>
            <span>{shortDate(project.startDate)} – {shortDate(project.endDate)}</span>
            <span>{project.year}</span>
          </p>
          <div className={styles.routeLine}>{traveler.routeStops.map((stop, index) => <span key={`${stop.code}-${index}`}>{index > 0 && <b>→</b>}{stop.code}</span>)}</div>
          <h1>Your route, at a glance. Every time shows the clock at its airport.</h1>
        </section>

        {nextEvent && <section className={styles.nextCard} aria-label="Next up">
          <span className={`${styles.nextLabel} ${styles.label}`}>Next up</span>
            <div className={styles.nextTime}>{(() => {
              // The zone abbreviation sets smaller than the clock it belongs to.
              const stamp = time(eventStart(nextEvent), zoneSource(nextEvent))
              const cut = stamp.lastIndexOf(" ")
              return cut > 0 ? <>{stamp.slice(0, cut)} <em>{stamp.slice(cut + 1)}</em></> : stamp
            })()}</div>
            <div className={styles.nextDate}>{new Date(eventStart(nextEvent)).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: zoneFor(zoneSource(nextEvent)) })}</div>
            <div className={styles.nextTitle}>{eventTitle(nextEvent)}</div>
            <div className={styles.nextRoute}>{eventSubtitle(nextEvent)}</div>
            <div className={styles.quickRow}>
              <a href={`#day-${nextEventDay?.date || eventStart(nextEvent).slice(0, 10)}`}>View day</a>
              <a className={styles.secondary} href={mapHref(nextEvent.kind === "shoot" ? nextEvent.location : nextEvent.kind === "hotel" ? nextEvent.address : `${nextEvent.origin} airport`)} target="_blank" rel="noreferrer">Open map</a>
            </div>
        </section>}

        <section className={styles.routeSection}>
          <div className={styles.sectionHead}><h2 className={styles.label}>Trip route</h2><p className={styles.label}>Swipe to scan</p></div>
          <div className={styles.routeMap}>{traveler.routeStops.map((stop, index) => (
            <div className={styles.stop} key={`${stop.code}-${index}`}>
              <span className={`${styles.stopCode} ${styles.label} ${stop.home ? styles.home : ""}`}>{stop.code}</span>
              <strong>{stop.city}</strong>
              <span>{stop.dates}</span>
            </div>
          ))}</div>
        </section>

        <nav className={styles.filters} aria-label="Filter itinerary">
          {(["all", "flight", "shoot", "hotel", "open"] as Filter[]).map((value) => (
            <button key={value} type="button" className={filter === value ? styles.activeFilter : ""} onClick={() => setFilter(value)} aria-pressed={filter === value}>
              {value === "all" ? "All" : value === "flight" ? "Flights" : value === "shoot" ? "Filming" : value === "hotel" ? "Hotels" : "Open items"}
            </button>
          ))}
        </nav>

        <section className={styles.timeline} aria-label="Full itinerary">
            {visibleDays.map(({ day, through }) => {
              const parts = dayParts(day.date)
              const lastParts = through ? dayParts(through) : null
            const dayBadge = badge(day.dayType, day.events)
            const events = filter === "all" || filter === "open" ? day.events : day.events.filter((event) => event.kind === filter)
            return <article className={styles.day} id={`day-${day.date}`} key={day.id}>
                <div className={styles.datebox}>
                  <span className={styles.label}>{lastParts ? `${parts.dow}–${lastParts.dow}` : parts.dow}</span>
                  <strong className={lastParts ? styles.range : ""}>{lastParts ? `${parts.day}–${lastParts.day}` : parts.day}</strong>
                  <span className={styles.label}>{lastParts && lastParts.month !== parts.month ? `${parts.month}–${lastParts.month}` : parts.month}</span>
                </div>
              <div className={styles.dayContent}>
                <div className={styles.dayTop}><h3>{dayPlace(day.events, day.dayType)}</h3><span className={`${styles.badge} ${styles.label}`}>{dayBadge.label}</span></div>
                {events.length ? events.sort((a, b) => eventStart(a).localeCompare(eventStart(b))).map((event) => (
                  <article className={styles.event} key={`${day.id}-${event.kind}-${event.id}`}>
                    <div className={styles.eventMain}>
                      <span className={`${styles.eventKind} ${styles.label}`}>{event.kind === "flight" ? "Flight" : event.kind === "hotel" ? "Hotel" : "Filming"}</span>
                      <div className={styles.eventTime}>{event.kind === "hotel" ? `Check-in ${time(event.checkInAt, event.address)}` : time(eventStart(event), zoneSource(event))}</div>
                      <h4>{eventTitle(event)}</h4>
                      <p>{eventSubtitle(event)}</p>
                      <details><summary>{event.kind === "shoot" ? "Filming details & questions" : event.kind === "flight" ? "Flight details" : "Hotel details"}<span className={styles.caret} aria-hidden>▸</span></summary><div className={styles.detailsBody}>{event.kind === "flight" ? <FlightDetails event={event} /> : event.kind === "hotel" ? <HotelDetails event={event} traveler={traveler} /> : <ShootDetails event={event} onAddNote={setActiveNote} showNotes={canReadEditorNotes} final={Boolean(itinerary.frozenAt)} />}</div></details>
                    </div>
                  </article>
                )) : <p className={styles.offCopy}>{/off/i.test(day.dayType) ? "Rest and reset at home." : "This day remains open."}</p>}
              </div>
            </article>
          })}
        </section>
      </main>

      <footer className={styles.footer}><span className={`${styles.wordmark} ${styles.footerLockup}`} aria-label="434 MEDIA">434 MEDIA</span><p className={styles.label}>Protected production itinerary · {itinerary.frozenAt ? "Final" : "Updates sync from Airtable"}</p></footer>

      {activeNote && <div className={styles.modalBackdrop} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setActiveNote(null) }}>
        <form className={styles.noteModal} onSubmit={saveNote}>
          <button className={styles.close} type="button" onClick={() => setActiveNote(null)} aria-label="Close"><X /></button>
          <h2>Add editor note</h2><p>{activeNote.company} · saved to the production record</p>
          <label htmlFor="editor-note">Note</label>
          <textarea id="editor-note" value={note} onChange={(event) => setNote(event.target.value)} autoFocus required />
          {error && <p className={styles.formError}>{error}</p>}
          <div className={styles.modalActions}><button type="button" onClick={() => setActiveNote(null)}>Cancel</button><button className={styles.save} disabled={saving}>{saving ? "Saving…" : "Save note"}</button></div>
        </form>
      </div>}
    </div>
  )
}

import { DomUtils, parseDocument } from "htmlparser2"
import type { ParsedEventData } from "../types/event-types"

interface ParseResult {
  success: boolean
  data?: ParsedEventData
  error?: string
}

type Platform = 'meetup' | 'eventbrite' | 'luma'

// Hardcoded allow-list of permitted domains for SSRF prevention.
// The canonical hostnames below are string literals — never derived from user input —
// so the URL passed to fetch() is built entirely from trusted constants + a sanitised path,
// which breaks the taint chain that static-analysis tools flag.
// A Map, not an object: an object also answers to its built-in names, so https://constructor/ would pass.
const PLATFORM_HOSTS = new Map<string, { canonical: string; platform: Platform }>([
  ['meetup.com',         { canonical: 'www.meetup.com',     platform: 'meetup' }],
  ['www.meetup.com',     { canonical: 'www.meetup.com',     platform: 'meetup' }],
  ['eventbrite.com',     { canonical: 'www.eventbrite.com', platform: 'eventbrite' }],
  ['www.eventbrite.com', { canonical: 'www.eventbrite.com', platform: 'eventbrite' }],
  ['lu.ma',              { canonical: 'lu.ma',              platform: 'luma' }], // redirects to luma.com
  ['luma.com',           { canonical: 'luma.com',           platform: 'luma' }],
  ['www.luma.com',       { canonical: 'luma.com',           platform: 'luma' }],
])

// Maximum URL length to prevent abuse
const MAX_URL_LENGTH = 2048

// Allowed characters in the path: letters, digits, hyphens, underscores, slashes, dots, tildes, percent-encoded sequences
const SAFE_PATH_RE = /^[a-zA-Z0-9\-._~/%]+$/

/**
 * Validate a user-supplied URL against the allow-list and return a safe URL
 * constructed entirely from hardcoded hostnames (no user-derived hostname in fetch target).
 */
function validateUrlForSSRF(url: string): { valid: true; safeUrl: string; platform: Platform } | { valid: false; error: string } {
  // Length check to prevent abuse
  if (!url || url.length > MAX_URL_LENGTH) {
    return { valid: false, error: "Invalid or excessively long URL." }
  }

  let urlObj: URL
  try {
    urlObj = new URL(url)
  } catch {
    return { valid: false, error: "Invalid URL format." }
  }

  // Only allow HTTPS protocol to prevent protocol-based attacks
  if (urlObj.protocol !== 'https:') {
    return { valid: false, error: "Only HTTPS URLs are supported for security reasons." }
  }

  // Reject URLs with authentication credentials
  if (urlObj.username || urlObj.password) {
    return { valid: false, error: "URLs with credentials are not allowed." }
  }

  // --- Hostname: looked up in hardcoded map (not derived from user input) ---
  const entry = PLATFORM_HOSTS.get(urlObj.hostname.toLowerCase())
  if (!entry) {
    return {
      valid: false,
      error: `Unsupported platform. Only meetup.com, eventbrite.com, luma.com, and lu.ma are supported.`
    }
  }

  // --- Pathname: sanitise to prevent path-traversal ---
  // Resolve the pathname (collapses ".." segments) and re-validate
  const resolvedPath = new URL(urlObj.pathname, 'https://x').pathname // normalises "/a/../b" → "/b"
  if (!SAFE_PATH_RE.test(resolvedPath)) {
    return { valid: false, error: "URL contains invalid characters." }
  }

  // Build the outgoing URL entirely from hardcoded hostname + sanitised path.
  // This breaks taint tracking: the hostname is a string literal from PLATFORM_HOSTS.
  const safeUrl = `https://${entry.canonical}${resolvedPath}`

  return { valid: true, safeUrl, platform: entry.platform }
}

// Redirects are followed by hand, never by fetch: at most this many, each one re-checked by nextHop().
const MAX_REDIRECTS = 2
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const REDIRECTED_ERROR = "The event page redirected to another location. Please use the final event URL directly."

/**
 * The address a redirect may lead to, or null when it is refused. The target passes the same allow-list as a pasted
 * address (https, known host, rebuilt from our own constants) and stays on the platform the first address named.
 */
function nextHop(location: string | null, from: string, platform: Platform): string | null {
  if (!location) return null
  let target: string
  try {
    target = new URL(location, from).href
  } catch {
    return null
  }
  const validation = validateUrlForSSRF(target)
  return validation.valid && validation.platform === platform ? validation.safeUrl : null
}

/** Fetch an allow-listed event page. Null when it redirects somewhere nextHop() refuses, or too many times. */
async function fetchEventPage(safeUrl: string, platform: Platform): Promise<{ response: Response; pageUrl: string } | null> {
  // One 15 second timeout for every hop together
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 15000)

  try {
    let pageUrl = safeUrl
    for (let redirects = 0; ; redirects++) {
      // SSRF Protection: pageUrl always comes from validateUrlForSSRF
      const response = await fetch(pageUrl, {
        // Proper headers to avoid blocking
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
          "Accept-Language": "en-US,en;q=0.9",
          "Accept-Encoding": "gzip, deflate, br",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
        signal: controller.signal,
        redirect: "manual", // Never let fetch follow a redirect itself: that would skip the allow-list
      })

      if (!REDIRECT_STATUSES.has(response.status)) return { response, pageUrl }

      // A redirect's body is never read
      await response.body?.cancel().catch(() => {})

      const next = redirects < MAX_REDIRECTS ? nextHop(response.headers.get("location"), pageUrl, platform) : null
      if (!next) return null
      pageUrl = next
    }
  } finally {
    clearTimeout(timeoutId)
  }
}

export async function parseEventUrl(url: string): Promise<ParseResult> {
  try {
    console.log(`🔍 Parsing event URL: ${url}`)

    // Validate URL against allow-list to prevent SSRF attacks
    const validation = validateUrlForSSRF(url)
    if (!validation.valid) {
      return { success: false, error: validation.error }
    }

    const { safeUrl, platform } = validation

    const page = await fetchEventPage(safeUrl, platform)
    if (!page) {
      return { success: false, error: REDIRECTED_ERROR }
    }

    const { response, pageUrl } = page

    if (!response.ok) {
      console.error(`❌ HTTP error: ${response.status} ${response.statusText}`)
      return {
        success: false,
        error: `Unable to access event page (${response.status}). The event may be private or require authentication.`,
      }
    }

    const html = await response.text()
    console.log(`✅ Successfully fetched HTML (${html.length} characters)`)

    const $ = loadPage(html)

    let result: ParsedEventData

    // Use the pre-validated platform instead of includes() checks
    if (platform === 'meetup') {
      result = await parseMeetupEvent($, pageUrl)
    } else if (platform === 'eventbrite') {
      result = await parseEventbriteEvent($, pageUrl)
    } else if (platform === 'luma') {
      result = await parseLumaEvent($, pageUrl)
    } else {
      // This should never happen due to earlier validation
      throw new Error("Unsupported platform")
    }

    console.log("🎉 Successfully parsed event:", result.title)

    return {
      success: true,
      data: result,
    }
  } catch (error) {
    console.error("❌ Error parsing event:", error)

    if (error instanceof TypeError && error.message.includes("fetch")) {
      return {
        success: false,
        error: "Network error. Please check the URL and try again.",
      }
    }

    // Handle abort errors from timeout
    if (error instanceof Error && error.name === "AbortError") {
      return {
        success: false,
        error: "Request timed out. Please try again.",
      }
    }

    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to parse event URL",
    }
  }
}

type PageElement = ReturnType<typeof DomUtils.findAll>[number]
type Page = ReturnType<typeof loadPage>

// One step of a selector: an optional tag, then any of .class and [name="value"]
const STEP_RE = /^([a-z][a-z0-9]*)?((?:\.[\w-]+|\[[\w:-]+="[^"\]]*"\])*)$/
const CONDITION_RE = /\.([\w-]+)|\[([\w:-]+)="([^"\]]*)"\]/g

function readStep(step: string): (element: PageElement) => boolean {
  const match = STEP_RE.exec(step)
  // A selector this reader does not know would otherwise match nothing and leave a field blank without a word
  if (!match || !step) throw new Error(`Unsupported selector: ${step}`)
  const [, tag, rest] = match
  const conditions = [...rest.matchAll(CONDITION_RE)].map(([, className, name, value]) => (element: PageElement) =>
    className
      ? (element.attribs.class ?? "").split(/\s+/).includes(className)
      : element.attribs[name] === value,
  )
  return (element) => (!tag || element.name === tag) && conditions.every((holds) => holds(element))
}

/**
 * The few page lookups the readers below need: a tag, a class, an attribute, "inside" (a space) and "or" (a comma).
 * Written on htmlparser2, which sanitize-html already brings, instead of cheerio, whose newest version still needs an
 * outdated copy of domutils.
 */
function loadPage(html: string) {
  const { children } = parseDocument(html)

  return (selector: string) => {
    const paths = selector.split(",").map((path) => path.trim().split(/\s+/).map(readStep))
    const found = DomUtils.findAll(
      (element) =>
        paths.some((path) => {
          if (!path[path.length - 1](element)) return false
          let above = element.parent
          for (let step = path.length - 2; step >= 0; step--) {
            while (above && !("attribs" in above && path[step](above))) above = above.parent
            if (!above) return false
            above = above.parent
          }
          return true
        }),
      children,
    )
    const result = (elements: PageElement[]) => ({
      first: () => result(elements.slice(0, 1)),
      /** The text of every match, joined. */
      text: () => DomUtils.textContent(elements),
      texts: () => elements.map((element) => DomUtils.textContent(element)),
      attr: (name: string): string | undefined => elements[0]?.attribs[name],
    })
    return result(found)
  }
}

type JsonObject = Record<string, unknown>

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

// schema.org's event types whose names do not end in "Event"
const OTHER_EVENT_TYPES = new Set(["Festival", "Hackathon", "EventSeries"])

/** Event, BusinessEvent, Festival, ..., written alone or as an address (https://schema.org/Festival). */
function isEventType(type: unknown): boolean {
  const name = text(type).split(/[/:#]/).pop() ?? ""
  return name.endsWith("Event") || OTHER_EVENT_TYPES.has(name)
}

/** The first structured-data block, in page order, that is an event with a start. */
function firstEvent(node: unknown): JsonObject | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = firstEvent(item)
      if (found) return found
    }
    return null
  }
  if (!isObject(node)) return null

  const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]]
  if (types.some(isEventType) && text(node.startDate)) return node

  return firstEvent(node["@graph"])
}

/**
 * Date (YYYY-MM-DD) and time (HH:MM) exactly as the page wrote them, which is the event's own local time. Never through
 * Date(): that converts to the server's zone, and an evening event moves to the next day. Blank when there is no time,
 * and both blank when the text is not an ISO date.
 */
function readDateTime(value: unknown): { date: string; time: string } {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/.exec(text(value))
  return { date: match?.[1] ?? "", time: match?.[2] ?? "" }
}

/** A name from a schema.org value: plain text, an object with a name, or the first of a list that has one. */
function readName(value: unknown): string {
  if (Array.isArray(value)) return value.map(readName).find(Boolean) ?? ""
  return isObject(value) ? text(value.name) : text(value)
}

/** The place: its name, or its address when it has no name. */
function readLocation(value: unknown): string {
  if (Array.isArray(value)) return value.map(readLocation).find(Boolean) ?? ""
  const name = readName(value)
  if (name || !isObject(value)) return name
  const { address } = value
  return isObject(address)
    ? `${text(address.streetAddress)} ${text(address.addressLocality)}`.trim()
    : text(address)
}

/** What the page's structured data says about its event, read the same way for every platform. */
function readStructuredEvent($: Page) {
  let event: JsonObject | null = null
  for (const block of $('script[type="application/ld+json"]').texts()) {
    try {
      event = firstEvent(JSON.parse(block || "null"))
    } catch (e) {
      console.warn("Failed to parse event JSON-LD:", e)
    }
    if (event) break
  }

  const start = readDateTime(event?.startDate)
  const end = readDateTime(event?.endDate)
  return {
    start_date: start.date,
    start_time: start.time,
    end_date: end.date,
    end_time: end.time,
    location: readLocation(event?.location),
    organizer: readName(event?.organizer),
    attendees: Array.isArray(event?.attendee) ? event.attendee.length : undefined,
  }
}

async function parseLumaEvent($: Page, url: string): Promise<ParsedEventData> {
  console.log("🔍 Parsing Lu.ma event...")

  // Lu.ma has excellent structured data and clean selectors
  const title =
    $('h1[data-testid="event-title"]').text().trim() ||
    $("h1").first().text().trim() ||
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("title").text().replace(" | Luma", "").trim() ||
    ""

  // Description from multiple sources
  const description =
    $('[data-testid="event-description"]').text().trim() ||
    $(".event-description").text().trim() ||
    $('meta[property="og:description"]').attr("content")?.trim() ||
    $('meta[name="description"]').attr("content")?.trim() ||
    ""

  // Lu.ma has excellent JSON-LD structured data
  const structured = readStructuredEvent($)
  let { start_date, start_time, location, organizer, attendees } = structured

  // Fallback parsing for Lu.ma specific selectors
  if (!start_date) {
    const dateElement = $('[data-testid="event-date"], .event-date, time').first()
    const start = readDateTime(dateElement.attr("datetime") || dateElement.text())
    start_date = start.date
    start_time = start.time
  }

  // Location fallback
  if (!location) {
    location =
      $('[data-testid="event-location"]').text().trim() ||
      $('[data-testid="venue-name"]').text().trim() ||
      $(".location").text().trim() ||
      $(".venue").text().trim() ||
      ""
  }

  // Organizer fallback
  if (!organizer) {
    organizer =
      $('[data-testid="host-name"]').text().trim() ||
      $('[data-testid="organizer-name"]').text().trim() ||
      $(".host-name").text().trim() ||
      $(".organizer").text().trim() ||
      ""
  }

  // Attendees fallback
  if (!attendees) {
    const attendeesText =
      $('[data-testid="attendee-count"]').text() || $(".attendee-count").text() || $(".rsvp-count").text()

    if (attendeesText) {
      const match = attendeesText.match(/(\d+)/)
      if (match) {
        attendees = Number.parseInt(match[1])
      }
    }
  }

  // Image - Lu.ma usually has good og:image
  const image =
    $('meta[property="og:image"]').attr("content") ||
    $('meta[name="twitter:image"]').attr("content") ||
    $('[data-testid="event-image"] img').attr("src") ||
    $(".event-image img").attr("src") ||
    ""

  return {
    title: title || "Untitled Event",
    description: description.slice(0, 500),
    start_date,
    start_time,
    end_date: structured.end_date,
    end_time: structured.end_time,
    location,
    organizer,
    attendees,
    image_url: image,
    event_url: url,
    source: "luma",
  }
}

async function parseMeetupEvent($: Page, url: string): Promise<ParsedEventData> {
  console.log("🔍 Parsing Meetup event...")

  // Multiple selectors for title (Meetup changes their structure frequently)
  const title =
    $('h1[data-testid="event-title"]').text().trim() ||
    $("h1").first().text().trim() ||
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("title").text().replace(" | Meetup", "").trim() ||
    ""

  // Description from multiple sources
  const description =
    $('div[data-testid="event-description"] p').first().text().trim() ||
    $(".event-description p").first().text().trim() ||
    $('meta[property="og:description"]').attr("content")?.trim() ||
    $('meta[name="description"]').attr("content")?.trim() ||
    ""

  // Try to extract structured data first
  const structured = readStructuredEvent($)
  let { start_date, start_time, location } = structured
  let attendees: number | undefined

  // Fallback date/time parsing
  if (!start_date) {
    const dateTimeElement = $("time").first()
    const start = readDateTime(dateTimeElement.attr("datetime") || dateTimeElement.text())
    start_date = start.date
    start_time = start.time
  }

  // Location fallback
  if (!location) {
    location =
      $('[data-testid="event-venue"]').text().trim() ||
      $(".venue-name").text().trim() ||
      $('meta[property="event:location"]').attr("content")?.trim() ||
      ""
  }

  // Organizer
  const organizer =
    structured.organizer ||
    $('[data-testid="organizer-name"]').text().trim() ||
    $(".organizer-name").text().trim() ||
    $('meta[property="event:organizer"]').attr("content")?.trim() ||
    ""

  // Attendees count
  const attendeesText = $('[data-testid="attendee-count"]').text() || $(".attendee-count").text()
  if (attendeesText) {
    const match = attendeesText.match(/(\d+)/)
    if (match) {
      attendees = Number.parseInt(match[1])
    }
  }

  // Image
  const image =
    $('meta[property="og:image"]').attr("content") ||
    $('meta[name="twitter:image"]').attr("content") ||
    $(".event-photo img").attr("src") ||
    ""

  return {
    title: title || "Untitled Event",
    description: description.slice(0, 500), // Limit description length
    start_date,
    start_time,
    end_date: structured.end_date,
    end_time: structured.end_time,
    location,
    organizer,
    attendees,
    image_url: image,
    event_url: url,
    source: "meetup",
  }
}

async function parseEventbriteEvent($: Page, url: string): Promise<ParsedEventData> {
  console.log("🔍 Parsing Eventbrite event...")

  const title =
    $("h1.event-title").text().trim() ||
    $(".summary-info h1").text().trim() ||
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("title").text().replace(" Tickets", "").trim() ||
    ""

  const description =
    $(".event-description p").first().text().trim() ||
    $(".summary-info .summary").text().trim() ||
    $('meta[property="og:description"]').attr("content")?.trim() ||
    ""

  // Structured data parsing
  const structured = readStructuredEvent($)
  let { start_date, start_time, location } = structured

  // Fallback parsing
  if (!start_date) {
    const dateElement = $(".event-date time, .date-info time").first()
    const start = readDateTime(dateElement.attr("datetime") || dateElement.text())
    start_date = start.date
    start_time = start.time
  }

  if (!location) {
    location =
      $(".event-venue").text().trim() ||
      $(".location-info").text().trim() ||
      $('meta[property="event:location"]').attr("content")?.trim() ||
      ""
  }

  const organizer =
    structured.organizer ||
    $(".organizer-name").text().trim() ||
    $(".event-organizer").text().trim() ||
    $('meta[property="event:organizer"]').attr("content")?.trim() ||
    ""

  const image =
    $('meta[property="og:image"]').attr("content") ||
    $('meta[name="twitter:image"]').attr("content") ||
    $(".event-hero-image img").attr("src") ||
    ""

  return {
    title: title || "Untitled Event",
    description: description.slice(0, 500),
    start_date,
    start_time,
    end_date: structured.end_date,
    end_time: structured.end_time,
    location,
    organizer,
    image_url: image,
    event_url: url,
    source: "eventbrite",
  }
}

/**
 * Offline. The events page (/admin/events) pastes a Meetup, Eventbrite or Luma link and lib/event-parser fills the form
 * from it (TSK-158). It must read every schema.org event type, keep the date and time the page wrote, return the names
 * the form reads, and follow a redirect only through the allow-list: the redirect limit is what stops a listed site
 * from pointing this server at another host. fetch is a stand-in; every event, venue and organizer is made up.
 */
import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseEventUrl } from "../event-parser"

process.env.TZ = "UTC" // as on the server, where an evening Central event is already tomorrow
for (const level of ["log", "warn", "error"] as const) console[level] = () => {}

const ROOT = join(__dirname, "..", "..")
const REDIRECTED = "The event page redirected to another location. Please use the final event URL directly."
const MEETUP = "https://www.meetup.com/example-group/events/1"
const EVENTBRITE = "https://www.eventbrite.com/e/1"
const LUMA = "https://luma.com/example-event"

const EVENT = {
  "@context": "https://schema.org",
  "@type": "Event",
  name: "Example Night Market",
  startDate: "2027-03-04T19:00:00-06:00",
  endDate: "2027-03-04T21:30:00-06:00",
  location: { "@type": "Place", name: "Example Hall" },
  organizer: { "@type": "Organization", name: "Example Organizer" },
}

const page = (...blocks: unknown[]) =>
  `<html><head><meta property="og:title" content="Example Night Market"><meta property="og:image" content="https://example.com/market.png">` +
  blocks.map((b) => `<script type="application/ld+json">${JSON.stringify(b)}</script>`).join("") +
  `</head><body></body></html>`

const redirect = (location: string | null, status = 308) => () =>
  new Response("moved", { status, headers: location === null ? {} : { location } })

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

/**
 * Serves the given addresses and records every request. It treats a redirect as Node's fetch does: "error" throws
 * "fetch failed" with the reason in `cause`, "follow" goes there unchecked, "manual" hands the response back.
 */
function serve(routes: Record<string, () => Response>) {
  const requested: string[] = []
  const get = async (url: string, init?: RequestInit): Promise<Response> => {
    requested.push(url)
    const response = routes[url]?.() ?? new Response("missing", { status: 404 })
    const location = response.headers.get("location")
    if (response.status < 300 || response.status > 399 || init?.redirect === "manual") return response
    if (init?.redirect === "error") throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") })
    return location ? get(new URL(location, url).href, init) : response
  }
  globalThis.fetch = ((url: string, init?: RequestInit) => get(String(url), init)) as typeof fetch
  return requested
}

async function parse(url: string, html: string): Promise<Record<string, unknown>> {
  serve({ [url]: () => new Response(html) })
  const result = await parseEventUrl(url)
  assert.ok(result.success && result.data, result.error)
  return { ...result.data }
}

const FILLED = {
  start_date: "2027-03-04",
  start_time: "19:00",
  end_date: "2027-03-04",
  end_time: "21:30",
  location: "Example Hall",
  organizer: "Example Organizer",
}
const pick = (data: Record<string, unknown>) => Object.fromEntries(Object.keys(FILLED).map((k) => [k, data[k]]))

for (const [site, url] of Object.entries({ Meetup: MEETUP, Eventbrite: EVENTBRITE, Luma: LUMA })) {
  test(`${site}: an evening Central event keeps its own date and time, place and organizer`, async () => {
    assert.deepEqual(pick(await parse(url, page(EVENT))), FILLED)
  })

  test(`${site}: an event subtype is an event`, async () => {
    for (const type of ["BusinessEvent", "FoodEvent", "https://schema.org/SocialEvent"]) {
      assert.deepEqual(pick(await parse(url, page({ ...EVENT, "@type": type }))), FILLED, type)
    }
  })

  test(`${site}: the type may be a list, and the event may sit in @graph or an array`, async () => {
    assert.deepEqual(pick(await parse(url, page({ ...EVENT, "@type": ["Thing", "MusicEvent"] }))), FILLED)
    const crumbs = { "@type": "BreadcrumbList", name: "Example" }
    assert.deepEqual(pick(await parse(url, page({ "@graph": [crumbs, { ...EVENT, "@type": "FoodEvent" }] }))), FILLED)
    assert.deepEqual(pick(await parse(url, page([crumbs, [EVENT]]))), FILLED)
  })

  test(`${site}: a date-only event has no time`, async () => {
    const data = await parse(url, page({ ...EVENT, startDate: "2027-03-04", endDate: "2027-03-05" }))
    assert.deepEqual([data.start_date, data.start_time, data.end_date, data.end_time], ["2027-03-04", "", "2027-03-05", ""])
  })
}

test("schema.org's event types whose names do not end in Event are events too, and other types are not", async () => {
  for (const type of ["Festival", "Hackathon", "EventSeries", "https://schema.org/Festival"]) {
    assert.deepEqual(pick(await parse(EVENTBRITE, page({ ...EVENT, "@type": type }))), FILLED, type)
  }
  for (const type of ["Product", "EventVenue", "NotAFestival"]) {
    assert.equal((await parse(EVENTBRITE, page({ ...EVENT, "@type": type }))).start_date, "", type)
  }
})

test("the first event with a start is used; other blocks and broken ones are passed over", async () => {
  const html = page(
    { "@type": "Organization", name: "Example Organizer", startDate: "2020-01-01" },
    { ...EVENT, startDate: undefined, location: "No start" },
    { ...EVENT, "@type": "FoodEvent" },
    { ...EVENT, startDate: "2028-01-01T08:00:00-06:00", location: "Later" },
  ).replace("<head>", `<head><script type="application/ld+json">{not json</script>`)
  assert.deepEqual(pick(await parse(EVENTBRITE, html)), FILLED)
})

test("a place without a name gives its address; a list gives the first that has one", async () => {
  const address = { "@type": "PostalAddress", streetAddress: "1 Example Street", addressLocality: "Exampleville" }
  const data = await parse(MEETUP, page({ ...EVENT, location: [{ "@type": "VirtualLocation" }, { "@type": "Place", address }] }))
  assert.equal(data.location, "1 Example Street Exampleville")
})

test("without structured data the <time> element is read as written, and wording that is not a date is left blank", async () => {
  const time = (inner: string) => page().replace("<body>", `<body><time ${inner}</time>`)
  const read = await parse(MEETUP, time(`datetime="2027-03-04T19:00:00-06:00">Thursday`))
  assert.deepEqual([read.start_date, read.start_time], ["2027-03-04", "19:00"])
  const wording = await parse(MEETUP, time(`>Mar 4, 7:00 PM CST`))
  assert.deepEqual([wording.start_date, wording.start_time], ["", ""])
})

test("without structured data or meta tags, the page's own elements fill the form", async () => {
  const body = (inner: string) => `<html><head><title>Example Night Market | Meetup</title></head><body>${inner}</body></html>`

  const meetup = await parse(MEETUP, body(`<h1 class="big">Example &amp; Friends</h1><h1>Second</h1>
    <p>Not this</p><div class="wide event-description"><section><p>The first</p><p>The second</p></section></div>
    <span class="venue-name">Example Hall</span><span class="organizer-name">Example Organizer</span>
    <span data-testid="attendee-count">42 going</span><div class="event-photo"><a><img src="https://example.com/a.png"></a></div>`))
  assert.deepEqual(
    [meetup.title, meetup.description, meetup.location, meetup.organizer, meetup.attendees, meetup.image_url],
    ["Example & Friends", "The first", "Example Hall", "Example Organizer", 42, "https://example.com/a.png"],
  )

  const eventbrite = await parse(EVENTBRITE, body(`<img src="https://example.com/no.png"><div class="summary-info"><h1>Example Fair</h1></div>
    <time datetime="2020-01-01">Not this</time><div class="date-info"><time datetime="2027-03-04T19:00:00-06:00">Thursday</time></div>
    <div class="event-hero-image"><img src="https://example.com/b.png"></div>`))
  assert.deepEqual(
    [eventbrite.title, eventbrite.start_date, eventbrite.start_time, eventbrite.image_url],
    ["Example Fair", "2027-03-04", "19:00", "https://example.com/b.png"],
  )

  const luma = await parse(LUMA, body(`<div data-testid="event-image"><img src="https://example.com/c.png"></div>
    <h1 data-testid="event-title">Example Meetup</h1><p class="host-name">Example Host</p>`))
  assert.deepEqual([luma.title, luma.organizer, luma.image_url], ["Example Meetup", "Example Host", "https://example.com/c.png"])

  assert.equal((await parse(MEETUP, body(""))).title, "Example Night Market", "the page's title, without the site's name")
})

test("a page with no elements at all still answers, with blanks", async () => {
  const data = await parse(LUMA, "")
  assert.deepEqual([data.title, data.start_date, data.location, data.image_url], ["Untitled Event", "", "", ""])
})

test("the returned names are the ones the events page reads", async () => {
  const source = readFileSync(join(ROOT, "app", "admin", "events", "page.tsx"), "utf8")
  const read = new Set([...source.matchAll(/\bparsed\.(\w+)/g)].map((m) => m[1]))
  assert.ok(read.size > 5, "the page no longer reads `parsed.<name>`")

  // What the page reads and the parser has never offered, and what the parser returns beyond the form.
  const notOffered = ["venue_name", "is_virtual", "is_free", "price"]
  const notInForm = ["attendees", "source"]
  for (const url of [MEETUP, EVENTBRITE, LUMA]) {
    const data = await parse(url, page(EVENT))
    const returned = Object.keys(data).filter((name) => !notInForm.includes(name))
    assert.deepEqual(returned.sort(), [...read].filter((name) => !notOffered.includes(name)).sort(), url)
    for (const name of returned.filter((n) => n !== "description")) assert.ok(data[name], `${name} is empty for ${url}`)
  }
})

test("a redirect on the same host is followed, and the form gets the address the page was read from", async () => {
  const requested = serve({ [MEETUP]: redirect("/example-group/events/1/"), [`${MEETUP}/`]: () => new Response(page(EVENT)) })
  const result = await parseEventUrl(MEETUP)
  assert.equal(result.success, true, result.error)
  assert.equal(result.data?.event_url, `${MEETUP}/`)
  assert.deepEqual(requested, [MEETUP, `${MEETUP}/`])
})

test("two redirects are followed and a third is refused", async () => {
  const hop = (n: number) => `https://www.eventbrite.com/e/example-${n}`
  const two = serve({ [hop(0)]: redirect(hop(1), 301), [hop(1)]: redirect(hop(2), 302), [hop(2)]: () => new Response(page(EVENT)) })
  assert.equal((await parseEventUrl(hop(0))).success, true)
  assert.equal(two.length, 3)

  const three = serve({ [hop(0)]: redirect(hop(1)), [hop(1)]: redirect(hop(2)), [hop(2)]: redirect(hop(3)), [hop(3)]: () => new Response(page(EVENT)) })
  assert.deepEqual(await parseEventUrl(hop(0)), { success: false, error: REDIRECTED })
  assert.deepEqual(three, [hop(0), hop(1), hop(2)])
})

test("a lu.ma link is followed to luma.com, and a www.luma.com link is read there", async () => {
  const short = "https://lu.ma/example-event"
  const requested = serve({ [short]: redirect(LUMA, 301), [LUMA]: () => new Response(page(EVENT)) })
  for (const url of [short, "https://www.luma.com/example-event"]) {
    const result = await parseEventUrl(url)
    assert.equal(result.success, true, result.error)
    assert.equal(result.data?.event_url, LUMA)
  }
  assert.deepEqual(requested, [short, LUMA, LUMA])
})

test("luma.com redirecting to another host, or to a lookalike, is refused with no second request", async () => {
  for (const target of ["https://example.com/example-event", "https://luma.com.example.com/", "https://notluma.com/", MEETUP]) {
    const requested = serve({ [LUMA]: redirect(target, 301), [target]: () => new Response(page(EVENT)) })
    assert.deepEqual(await parseEventUrl(LUMA), { success: false, error: REDIRECTED }, target)
    assert.deepEqual(requested, [LUMA], target)
  }
})

test("the events page accepts a pasted link for every listed host", () => {
  const source = readFileSync(join(ROOT, "app", "admin", "events", "page.tsx"), "utf8")
  const written = /const urlPattern = \/(.+)\/i\n/.exec(source)
  assert.ok(written, "the page's link pattern has moved")
  const pattern = new RegExp(written[1], "i")
  for (const url of [MEETUP, EVENTBRITE, LUMA, "https://www.luma.com/example-event", "https://lu.ma/example-event"]) assert.match(url, pattern)
  assert.doesNotMatch("https://notluma.com/example-event", pattern)
})

const REFUSED: Record<string, string | null> = {
  "another host": "https://example.com/example-group/events/1/",
  "another host, scheme left out": "//example.com/example-group/events/1/",
  "a host that starts like a listed one": "https://www.meetup.com.example.com/events/1/",
  "http on the same host": "http://www.meetup.com/example-group/events/1/",
  "this machine": "https://127.0.0.1/",
  "a private address": "https://10.0.0.5/",
  "the cloud metadata address": "https://169.254.169.254/latest/meta-data/",
  "another platform": "https://www.eventbrite.com/e/1",
  "an address that cannot be read": "https://",
  "no address": null,
}
for (const [what, location] of Object.entries(REFUSED)) {
  test(`a redirect to ${what} is refused with the redirect message and no second request`, async () => {
    const target = location && URL.canParse(location, MEETUP) ? new URL(location, MEETUP).href : null
    const requested = serve({ [MEETUP]: redirect(location), ...(target && { [target]: () => new Response(page(EVENT)) }) })
    assert.deepEqual(await parseEventUrl(MEETUP), { success: false, error: REDIRECTED })
    assert.deepEqual(requested, [MEETUP])
  })
}

test("the second redirect is checked like the first", async () => {
  const requested = serve({ [MEETUP]: redirect(`${MEETUP}/`), [`${MEETUP}/`]: redirect("https://example.com/") })
  assert.deepEqual(await parseEventUrl(MEETUP), { success: false, error: REDIRECTED })
  assert.deepEqual(requested, [MEETUP, `${MEETUP}/`])
})

test("a redirect's body is discarded, not read", async () => {
  let cancelled = false
  const body = new ReadableStream({ cancel: () => { cancelled = true } })
  serve({
    [MEETUP]: () => new Response(body, { status: 308, headers: { location: `${MEETUP}/` } }),
    [`${MEETUP}/`]: () => new Response(page(EVENT)),
  })
  assert.equal((await parseEventUrl(MEETUP)).success, true)
  assert.equal(cancelled, true)
})

test("the 15 second limit covers every hop together", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  // Each hop takes 8 seconds: either alone is inside the limit, both are not.
  globalThis.fetch = ((url: string, init: RequestInit) =>
    new Promise((resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason))
      setTimeout(() => resolve(url === MEETUP ? redirect(`${MEETUP}/`)() : new Response(page(EVENT))), 8000)
    })) as typeof fetch
  const pending = parseEventUrl(MEETUP)
  t.mock.timers.tick(8000)
  await settle()
  t.mock.timers.tick(8000)
  assert.deepEqual(await pending, { success: false, error: "Request timed out. Please try again." })
})

test("a site that cannot be reached is still a network error, not a redirect", async () => {
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") })
  }) as typeof fetch
  assert.deepEqual(await parseEventUrl(MEETUP), { success: false, error: "Network error. Please check the URL and try again." })
})

test("the pasted address keeps its own limits: nothing is requested for http, an unlisted host or a lookalike", async () => {
  const requested = serve({})
  for (const url of [
    "http://www.meetup.com/example-group/events/1",
    "https://example.com/events/1",
    "https://127.0.0.1/",
    "https://luma.com.example.com/example-event",
    "https://notluma.com/example-event",
    // Built-in names of a plain object, which a lookup by key would find
    "https://constructor/",
    "https://__proto__/",
  ]) {
    assert.equal((await parseEventUrl(url)).success, false, url)
  }
  assert.deepEqual(requested, [])
})

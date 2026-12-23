/**
 * Offline. What the events form (/admin/events) sends, what is stored, and what the page reads back (TSK-160). Every
 * field the form shows must survive a save and an edit, on both sites, and a plain date must stay that day in
 * San Antonio. Every event is made up.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { eventDay, eventForForm, eventFormError, eventHasEnded, storedCategory, storedEventFields } from "../event-form"
import type { Event } from "../../types/event-types"

process.env.TZ = "America/Chicago" // as in the browser of someone in San Antonio

const read = (file: string) => readFileSync(join(__dirname, "..", "..", file), "utf8")

const FORM = {
  title: " Example Night Market ",
  description: "<p>Example</p>",
  start_date: "2027-03-04",
  end_date: "2027-03-06",
  start_time: "19:00",
  end_time: "21:30",
  location: "Example City, TX",
  venue_name: "Example Hall",
  venue_address: "1 Example St",
  image_url: "https://example.com/market.png",
  event_url: "https://example.com/market",
  category: "Conference",
  organizer: "Example Organizer",
  is_virtual: false,
  is_free: false,
  price: "Example price",
  status: "upcoming",
}

/** Stores the fields as the database does (a merge), and reads them back as the page does. */
const saved = (body: Record<string, unknown>, before: Partial<Event> = {}) => {
  const fields = Object.entries(storedEventFields(body)).filter(([, v]) => v !== undefined)
  const stored = { ...before, ...Object.fromEntries(fields) } as Event
  return { stored, shown: eventForForm({ ...stored, id: "event-1" }) }
}

test("every field the form shows survives a save, at each value it can take", () => {
  const variants = [{}, { status: "past" }, { status: "cancelled" }, { is_virtual: true }, { is_free: true, price: "Free" }, { location: "Online" }]
  for (const variant of variants) {
    const form = { ...FORM, ...variant }
    const { shown } = saved(form)
    for (const [key, value] of Object.entries(form))
      assert.deepEqual(shown[key as keyof typeof shown], typeof value === "string" ? value.trim() : value, `${key} with ${JSON.stringify(variant)}`)
  }
})

test("the test above covers every field the page holds", () => {
  const page = read("app/admin/events/page.tsx")
  const state = page.slice(page.indexOf("const [formData, setFormData] = useState({"), page.indexOf("const [isSaving"))
  assert.deepEqual([...state.matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]).sort(), Object.keys(FORM).sort())
})

test("a cancelled event can be put back, and an older event's virtual tick goes by its location", () => {
  const { stored } = saved({ ...FORM, status: "cancelled" })
  assert.equal(saved({ status: "upcoming" }, stored).shown.status, "upcoming")
  assert.equal(eventForForm({ id: "e", title: "t", date: "2027-03-04", location: "Online" } as Event).is_virtual, true)
})

test("opening an event and saving it unchanged changes nothing", () => {
  const first = saved(FORM)
  const second = saved(first.shown, first.stored)
  assert.deepEqual(second.stored, first.stored)
  for (const category of ["conference", "workshop", "meetup", "networking", "other"])
    assert.equal(storedCategory(eventForForm({ id: "e", title: "t", date: "2027-03-04", category } as Event).category), category)
})

test("a stored category maps to itself, and a form-only one to the nearest stored one", () => {
  assert.equal(storedCategory("workshop"), "workshop")
  assert.equal(storedCategory("Launch Party"), "networking")
  assert.equal(storedCategory("no such category"), "other")
  assert.equal(storedCategory(undefined), "other")
})

test("a cleared field is cleared, and a field that was not sent is left alone", () => {
  const { stored } = saved(FORM)
  const cleared = saved({ end_date: "", end_time: "" }, stored)
  assert.equal(cleared.shown.end_date, "")
  assert.equal(cleared.shown.end_time, "")
  assert.equal(cleared.shown.venue_name, "Example Hall")
  assert.equal(cleared.shown.title, "Example Night Market")
  assert.deepEqual(storedEventFields({}), {})
})

test("an event with no end date is not given one, and a blank organizer gets the site's own", () => {
  const event = { id: "e", title: "t", date: "2027-03-04" } as Event
  assert.equal(eventForForm(event).end_date, "")
  assert.equal(eventForForm(event, "Example Site").organizer, "Example Site")
  assert.equal(storedEventFields({ organizer: " " }, "Example Site").organizer, "Example Site")
})

test("what is refused, new and edited", () => {
  assert.equal(eventFormError(FORM, true), null)
  assert.equal(eventFormError({ ...FORM, title: " " }, true), "Title is required")
  assert.equal(eventFormError({ ...FORM, start_date: undefined }, true), "Start date is required")
  assert.equal(eventFormError({ ...FORM, location: "" }, true), "Location is required")
  assert.equal(eventFormError({ ...FORM, end_date: "2027-03-03" }, true), "The end date is before the start date")
  assert.equal(eventFormError({ end_time: "22:00" }, false), null)
  assert.equal(eventFormError({ title: "" }, false), "Title is required")
})

test("the date badge shows the event's own day in San Antonio, all year", () => {
  for (const date of ["2027-01-01", "2027-03-14", "2027-07-04", "2027-11-07", "2027-12-31"]) {
    const day = eventDay(date)
    assert.deepEqual([day.getFullYear(), day.getMonth() + 1, day.getDate()], date.split("-").map(Number), date)
  }
  assert.equal(new Date("2027-01-01").getDate(), 31, "the old way showed the day before")
})

test("an event is over the day after its last day, by San Antonio's calendar", () => {
  const evening = new Date("2027-03-05T02:30:00Z") // 8:30 pm on March 4 in San Antonio, already March 5 in UTC
  assert.equal(eventHasEnded({ date: "2027-03-04" }, evening), false)
  assert.equal(eventHasEnded({ date: "2027-03-03" }, evening), true)
  assert.equal(eventHasEnded({ date: "2027-03-01", end_date: "2027-03-04" }, evening), false)
  assert.equal(eventHasEnded({ date: "2027-03-01", end_date: "" }, evening), true)
  assert.equal(eventHasEnded({}, evening), false)
})

test("each site's edit route answers the method the page saves with", () => {
  const page = read("app/admin/events/page.tsx")
  const save = page.slice(page.indexOf("const handleSave"), page.indexOf("const handleDelete"))
  const method = /method: activeWebsite === "434media" \? "([A-Z]+)" : "([A-Z]+)"/.exec(save)
  assert.ok(method, "the page picks the method by site")
  for (const [site, verb] of [["events", method[1]], ["events-aims", method[2]]])
    assert.match(read(`app/api/admin/${site}/[id]/route.ts`), new RegExp(`export async function ${verb}\\(`), site)
})

test("the page reads no event date through UTC", () => {
  assert.doesNotMatch(read("app/admin/events/page.tsx"), /new Date\([^)]*(?:start|end)_date/)
})

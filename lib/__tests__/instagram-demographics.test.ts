/**
 * Offline. Meta began refusing the audience request without a time window, so the panel was empty on all four brands.
 * With the window sent, it refuses to describe fewer than about 100 engaged people, so the panel falls back to followers.
 * Every number here is invented. Run: tsx --test lib/__tests__/instagram-demographics.test.ts
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { InstagramDemographics } from "../../components/instagram/InstagramDemographics"
import type { InstagramDemographics as Demographics } from "../../types/instagram-insights"
import { loadInstagramDemographics, parseAgeGender, parseBreakdown } from "../instagram-demographics"

const answer = (dimension_keys: string[] | undefined, rows: Array<[string[], number]>) => ({
  data: [{ total_value: { breakdowns: [{ dimension_keys, results: rows.map(([dimension_values, value]) => ({ dimension_values, value })) }] } }],
})

const good = (breakdown: string) =>
  breakdown === "country"
    ? answer(["timeframe", "country"], [[["THIS_MONTH", "MX"], 3], [["THIS_MONTH", "US"], 9]])
    : breakdown === "city"
      ? answer(["timeframe", "city"], [[["THIS_MONTH", "San Antonio, Texas"], 7]])
      : answer(["timeframe", "age", "gender"], [[["THIS_MONTH", "25-34", "F"], 5]])

// Followers have no window, so their rows name none.
const goodFollowers = (breakdown: string) =>
  breakdown === "country"
    ? answer(["country"], [[["CA"], 11], [["US"], 40]])
    : breakdown === "city"
      ? answer(["city"], [[["El Paso, Texas"], 21]])
      : answer(["age", "gender"], [[["35-44", "M"], 17]])

const followerLists = {
  countries: [{ dimension: "US", value: 40 }, { dimension: "CA", value: 11 }],
  cities: [{ dimension: "El Paso, Texas", value: 21 }],
  age_gender: [{ age: "35-44", gender: "M", value: 17 }],
}
const noLists = { countries: [], cities: [], age_gender: [] }

const isEngaged = (p: Record<string, string>) => p.metric === "engaged_audience_demographics"
// The words arrive inside the routes' own error text; the last test here holds the routes to it.
const tooFew = () => new Error("Instagram API error: 400 - Not enough users")
const otherError = () => new Error("Instagram API error: 400 - Invalid parameter")

const panel = (demographics: Demographics | null) =>
  renderToStaticMarkup(createElement(InstagramDemographics, { demographics }))

test("every engaged request carries Meta's window, and no request carries since or until", async () => {
  const sent: Array<Record<string, string>> = []
  const data = await loadInstagramDemographics(async (params) => {
    sent.push(params)
    return good(params.breakdown)
  })
  const engaged = sent.filter((p) => p.metric === "engaged_audience_demographics")
  assert.deepEqual(engaged.map((p) => p.breakdown).sort(), ["age,gender", "city", "country"])
  for (const p of engaged) assert.equal(p.timeframe, "this_month", p.breakdown)
  for (const p of sent) assert.ok(!("since" in p) && !("until" in p), p.metric)
  assert.deepEqual(data.engaged_audience, {
    countries: [{ dimension: "US", value: 9 }, { dimension: "MX", value: 3 }],
    cities: [{ dimension: "San Antonio, Texas", value: 7 }],
    age_gender: [{ age: "25-34", gender: "F", value: 5 }],
  })
})

test("the window's name is never shown as a place or an age, with or without the keys", () => {
  for (const window of ["THIS_MONTH", "THIS_WEEK", "LAST_90_DAYS", "PREV_MONTH"]) {
    for (const keys of [["timeframe", "country"], undefined]) {
      assert.deepEqual(parseBreakdown(answer(keys, [[[window, "US"], 4]]), "country"), [{ dimension: "US", value: 4 }], window)
    }
    for (const keys of [["timeframe", "age", "gender"], undefined]) {
      assert.deepEqual(parseAgeGender(answer(keys, [[[window, "65+", "M"], 2]])), [{ age: "65+", gender: "M", value: 2 }], window)
    }
  }
})

test("the older list of values still reads, and an empty or broken answer is an empty list", () => {
  assert.deepEqual(parseBreakdown({ data: [{ values: [{ value: { US: 2, "Austin, Texas": 6 } }] }] }, "city"), [
    { dimension: "Austin, Texas", value: 6 },
    { dimension: "US", value: 2 },
  ])
  assert.deepEqual(parseAgeGender({ data: [{ values: [{ value: { "18-24,F": 3 } }] }] }), [{ age: "18-24", gender: "F", value: 3 }])
  for (const empty of [null, {}, { data: [] }, answer(["timeframe", "country"], [])]) {
    assert.deepEqual(parseBreakdown(empty, "country"), [])
    assert.deepEqual(parseAgeGender(empty), [])
  }
})

test("one refused request costs its own list; when all are refused it fails instead of showing zero", async () => {
  mock.method(console, "error", () => {})
  const oneDown = await loadInstagramDemographics(async (p) => {
    if (p.breakdown === "city" || p.metric === "follower_demographics") throw new Error("refused")
    return good(p.breakdown)
  })
  assert.equal(oneDown.engaged_audience.countries.length, 2)
  assert.deepEqual(oneDown.engaged_audience.cities, [])
  assert.equal(oneDown.follower_demographics, null)
  await assert.rejects(loadInstagramDemographics(async () => { throw new Error("refused") }), /refused/)
})

test("too few engaged people is no data, not a failure: the followers are read, and the panel says so", async () => {
  const logged = mock.method(console, "error", () => {})
  logged.mock.resetCalls()
  const data = await loadInstagramDemographics(async (p) => {
    if (isEngaged(p)) throw tooFew()
    return goodFollowers(p.breakdown)
  })
  assert.deepEqual(data, { engaged_audience: noLists, follower_demographics: followerLists })
  assert.equal(logged.mock.callCount(), 0)
  const html = panel(data)
  assert.match(html, /Followers · all time · Total listed: 51</)
  assert.doesNotMatch(html, /Engaged audience|last 30 days/)
})

test("one failed follower list keeps the others", async () => {
  mock.method(console, "error", () => {})
  for (const [down, list] of [["country", "countries"], ["city", "cities"], ["age,gender", "age_gender"]] as const) {
    const data = await loadInstagramDemographics(async (p) => {
      if (isEngaged(p)) throw tooFew()
      if (p.breakdown === down) throw otherError()
      return goodFollowers(p.breakdown)
    })
    assert.deepEqual(data.follower_demographics, { ...followerLists, [list]: [] }, down)
  }
})

test("engaged people win when there are any, and only they are labelled as the last 30 days", async () => {
  const data = await loadInstagramDemographics(async (p) => (isEngaged(p) ? good(p.breakdown) : goodFollowers(p.breakdown)))
  assert.deepEqual(data.follower_demographics, followerLists)
  const html = panel(data)
  assert.match(html, /Engaged audience · last 30 days · Total listed: 12</)
  assert.doesNotMatch(html, /Followers/)
})

test("with nothing to show, a real failure is thrown, even beside too few engaged people", async () => {
  mock.method(console, "error", () => {})
  await assert.rejects(loadInstagramDemographics(async () => { throw otherError() }), /Invalid parameter/)
  await assert.rejects(
    loadInstagramDemographics(async (p) => { throw isEngaged(p) ? tooFew() : otherError() }),
    /Invalid parameter/,
  )
})

test("the empty panel gives the reason: too small an account, or a failed read", async () => {
  const data = await loadInstagramDemographics(async () => { throw tooFew() })
  assert.deepEqual(data, { engaged_audience: noLists, follower_demographics: null })
  assert.match(panel(data), /Instagram sent no audience data\. It needs at least 100 followers\./)
  assert.match(panel(null), /Could not read it from Instagram\. Refresh to try again\./)
  assert.doesNotMatch(panel(null), /followers/)
})

test("all four brand routes use it, and none keeps its own copy", () => {
  for (const route of ["ampd", "milcity", "txmx", "vemos"]) {
    const src = readFileSync(join(__dirname, "..", "..", "app", "api", "instagram", route, "route.ts"), "utf8")
    assert.match(src, /await loadInstagramDemographics\(/, route)
    assert.doesNotMatch(src, /engaged_audience_demographics/, route)
    // Meta's words must stay in the error text, or "Not enough users" cannot be told from a failure.
    assert.match(src, /new Error\(`Instagram API error: \$\{response\.status\} - \$\{errorData\.error\?\.message/, route)
  }
})

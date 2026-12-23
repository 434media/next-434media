/**
 * Offline. Meta began refusing the audience request without a time window, so the panel was empty on all four brands.
 * Every number here is invented. Run: tsx --test lib/__tests__/instagram-demographics.test.ts
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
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

test("all four brand routes use it, and none keeps its own copy", () => {
  for (const route of ["ampd", "milcity", "txmx", "vemos"]) {
    const src = readFileSync(join(__dirname, "..", "..", "app", "api", "instagram", route, "route.ts"), "utf8")
    assert.match(src, /await loadInstagramDemographics\(/, route)
    assert.doesNotMatch(src, /engaged_audience_demographics/, route)
  }
})

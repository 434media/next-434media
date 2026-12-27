/**
 * Offline. A brand's yearly goal counts this year's wins only (TSK-179; lib/crm/brand-goals.ts). The goals bar used to add
 * up every win ever recorded. The year is Central time's, so a deal won on the evening of December 31 in San Antonio
 * belongs to that year although it is already January 1 in UTC. Every deal and figure here is invented.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { centralYear, isWinThisYear, matchesBrandGoal, wonThisYear, type GoalDeal } from "../crm/brand-goals"

const win = (fields: GoalDeal): GoalDeal => ({ brand: "Example Brand", is_opportunity: true, disposition: "closed_won", pitch_value: 100, ...fields })
const GOAL = { brand: "Example Brand" }

// Central is six hours behind UTC on New Year's: the year changes at 06:00Z.
const LAST_MINUTE_OF_2026 = "2027-01-01T05:59:59.999Z"
const FIRST_MINUTE_OF_2027 = "2027-01-01T06:00:00.000Z"

test("the year changes at midnight in Central time, not in UTC", () => {
  assert.equal(centralYear(LAST_MINUTE_OF_2026), 2026)
  assert.equal(centralYear(FIRST_MINUTE_OF_2027), 2027)
  assert.equal(centralYear(new Date(FIRST_MINUTE_OF_2027)), 2027)
  // A bare date is that calendar day. Read as an instant it would be UTC midnight, still the day before in Central.
  assert.equal(centralYear("2027-01-01"), 2027)
  assert.equal(centralYear("2026-12-31"), 2026)
  for (const none of [undefined, "", "not a date"]) assert.equal(centralYear(none), null, String(none))
})

test("the goals bar across the year boundary: the win counts on December 31 and no longer on January 1", () => {
  const deals = [
    win({ archived_at: LAST_MINUTE_OF_2026, pitch_value: 100 }),
    win({ archived_at: FIRST_MINUTE_OF_2027, pitch_value: 20 }),
    win({ archived_at: "2025-06-01T12:00:00.000Z", pitch_value: 3 }),
  ]
  // The evening of December 31 in Central, already January 1 in UTC.
  assert.equal(wonThisYear(deals, GOAL, new Date("2027-01-01T05:30:00.000Z")), 100)
  assert.equal(wonThisYear(deals, GOAL, new Date("2027-01-01T06:30:00.000Z")), 20)
  assert.equal(wonThisYear(deals, GOAL, new Date("2025-12-31T23:00:00.000Z")), 3)
})

test("a win is dated by when it was archived, else by its last update; with neither it counts in no year", () => {
  const now = new Date("2027-03-01T18:00:00.000Z")
  assert.equal(isWinThisYear(win({ archived_at: "2026-11-02T18:00:00.000Z", updated_at: "2027-02-01T18:00:00.000Z" }), now), false, "a later edit does not move a win into this year")
  assert.equal(isWinThisYear(win({ archived_at: "2027-01-15T18:00:00.000Z", updated_at: "2026-01-01T18:00:00.000Z" }), now), true)
  assert.equal(isWinThisYear(win({ updated_at: "2027-02-01T18:00:00.000Z" }), now), true)
  assert.equal(isWinThisYear(win({ archived_at: "", updated_at: "2027-02-01T18:00:00.000Z" }), now), true)
  assert.equal(isWinThisYear(win({}), now), false)
})

test("only wins of the goal's brands count", () => {
  const now = new Date("2027-03-01T18:00:00.000Z")
  const updated_at = "2027-02-01T18:00:00.000Z"
  const deals = [
    win({ updated_at, pitch_value: 100 }),
    win({ updated_at, disposition: "closed_lost", pitch_value: 1 }),
    win({ updated_at, disposition: "proposal", pitch_value: 2 }),
    win({ updated_at, is_opportunity: false, pitch_value: 4 }),
    win({ updated_at, brand: "Another Brand", pitch_value: 30 }),
    win({ updated_at, brand: undefined, pitch_value: 8 }),
    win({ updated_at, pitch_value: undefined }),
  ]
  assert.equal(wonThisYear(deals, GOAL, now), 100)
  assert.equal(wonThisYear(deals, { brand: "Example Brand", includedBrands: ["Example Brand", "Another Brand"] }, now), 130)
  assert.equal(wonThisYear([], GOAL, now), 0)
  assert.ok(matchesBrandGoal("Example Brand", { brand: "Example Brand", includedBrands: [] }))
  assert.ok(!matchesBrandGoal(undefined, GOAL))
})

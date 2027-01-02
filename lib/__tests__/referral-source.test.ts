import assert from "node:assert/strict"
import { test } from "node:test"
import { REFERRAL_OTHER, REFERRAL_PERSON, REFERRAL_SOURCES, referralAnswer } from "../start-a-production"

test("a listed choice is stored as it reads", () => {
  for (const s of REFERRAL_SOURCES) if (s !== REFERRAL_OTHER && s !== REFERRAL_PERSON) assert.equal(referralAnswer(s, "ignored"), s)
})

test("a referral is stored with the name to thank, or without one", () => {
  assert.equal(referralAnswer(REFERRAL_PERSON, " Jane Doe "), "Referral: Jane Doe")
  assert.equal(referralAnswer(REFERRAL_PERSON, " "), "Referral")
})

test("Other is stored with its text, and is not an answer without it", () => {
  assert.equal(referralAnswer(REFERRAL_OTHER, "  a friend's newsletter "), "Other: a friend's newsletter")
  assert.equal(referralAnswer(REFERRAL_OTHER, "   "), "")
  assert.equal(referralAnswer("", ""), "")
})

test("the list has no repeats and ends with Other", () => {
  assert.equal(new Set(REFERRAL_SOURCES).size, REFERRAL_SOURCES.length)
  assert.equal(REFERRAL_SOURCES.at(-1), REFERRAL_OTHER)
})

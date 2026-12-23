/**
 * Offline. The four Instagram routes called a helper that did not exist when a follow count came back as a list of
 * values with breakdowns, so that answer would have ended in an error. Run: tsx --test lib/__tests__/instagram-follow-dimension.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isFollowDimension } from "../instagram-follow-dimension"

test("a new follow counts as a follow, whichever way Instagram names it, and an unfollow does not", () => {
  for (const d of ["FOLLOWER", "NON_FOLLOWER", "nonfollower", "follow", "Follows"]) {
    assert.equal(isFollowDimension("follows", d), true, d)
    assert.equal(isFollowDimension("unfollows", d), false, d)
  }
  for (const d of ["UNFOLLOW", "unfollows"]) {
    assert.equal(isFollowDimension("unfollows", d), true, d)
    assert.equal(isFollowDimension("follows", d), false, d)
  }
  for (const d of ["", null, undefined, "reel", 7]) assert.equal(isFollowDimension("follows", d), false, String(d))
})

test("no Instagram route calls the helper that never existed", () => {
  for (const route of ["ampd", "milcity", "txmx", "vemos"]) {
    const src = readFileSync(join(__dirname, "..", "..", "app", "api", "instagram", route, "route.ts"), "utf8")
    assert.doesNotMatch(src, /matchesDimension/, route)
    assert.match(src, /import \{ isFollowDimension \}/, route)
    assert.match(src, /isFollowDimension\(field, d\)/, route)
  }
})

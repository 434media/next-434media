/**
 * Offline. Sign-in and roles, review 2026-12-09 (PR 2). The proof for H1 and H3; H2 is in admin-route-roles.test.ts
 * ("the Feed's writes are full admin only"), which now scans every route under app/api.
 *
 * H1. Every guard takes the session from lib/auth.ts getSession, which refuses a cross-site or sibling-subdomain request
 *     (ADM-14) and re-checks the roster, "sign out everywhere" included (sessions_valid_after, ADM-3). Only lib/auth.ts
 *     reads the admin cookie for a decision; proxy.ts reads it for the founder pages' status only, and the page and its
 *     API check again through the guard.
 * H3. A travel viewer's itinerary leaves the server without editor notes, from the page and from the API.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { itineraryForReader } from "../travel/editor-notes"
import type { TravelItineraryPayload } from "../travel/types"

const ROOT = join(__dirname, "..", "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) return []
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx)$/.test(name) ? [path] : []
  })
}

// ---- H1 ----

test("H1: the founder guard takes its session from lib/auth getSession, not from the cookie", () => {
  const src = read("lib/founder-guard.ts")
  assert.doesNotMatch(src, /\bparseSessionCookie\b|\bSESSION_COOKIE\b|\bcookies\(\)/, "founder-guard reads the cookie itself")
  assert.match(src, /import\(["']\.\/auth["']\)\)\.getSession\(\)/, "founder-guard does not read lib/auth getSession")
  for (const fn of ["requireFounder", "founderPageAccess"]) {
    const at = src.indexOf(`export async function ${fn}(`)
    assert.ok(at >= 0, `${fn}: not found`)
    assert.match(src.slice(at, src.indexOf("\n}\n", at)), /await getSession\(\)/, `${fn}: does not use the checked session`)
  }
})

test("H1: only lib/auth.ts reads the admin session cookie for a decision (proxy.ts: founder page status only)", () => {
  const allowed = new Set(["lib/auth.ts", "lib/session-cookie.ts", "proxy.ts"])
  const readers = [...sources(join(ROOT, "lib")), ...sources(join(ROOT, "app")), join(ROOT, "proxy.ts")]
    .map((file) => relative(ROOT, file).split(sep).join("/"))
    .filter((file) => /\bparseSessionCookie(WithExpiry)?\b|\bSESSION_COOKIE\b/.test(read(file)))
    .filter((file) => !allowed.has(file))
  assert.deepEqual(readers, [], "read the session through lib/auth.ts getSession, which runs the cross-site and roster checks")
  const proxy = read("proxy.ts")
  assert.equal(proxy.match(/\bparseSessionCookie\(/g)?.length ?? 0, 1, "proxy.ts: one cookie read, for founderOnlyRefusal")
})

test("H1: lib/auth's session read runs the cross-site check and the roster re-check with the sign-out cut-off", () => {
  const src = read("lib/auth.ts")
  const at = src.indexOf("async function currentSession(")
  const body = src.slice(at, src.indexOf("\n}\n", at))
  assert.match(body, /crossSiteRefused\(await headers\(\)\)/)
  assert.match(body, /rosterChecker\.decide\(/)
  assert.match(body, /applyRosterDecision\(parsed\.user, decision, signedInAt\(parsed\.expiresAt\)\)/)
  for (const guard of ["requireSendCapable", "requireFullAdmin", "requireAdmin"]) {
    const g = src.indexOf(`export async function ${guard}(`)
    assert.ok(g >= 0, `${guard}: not found`)
    assert.match(src.slice(g, src.indexOf("\n}\n", g)), /await getSession\(\)/, `${guard}: not on getSession`)
  }
})

// ---- H3 ----

const NOTE = "Private: the interviewee asked us not to mention the merger"
function itinerary(): TravelItineraryPayload {
  return {
    projectSlug: "proj",
    travelerSlug: "trav",
    syncedAt: "2026-01-01T00:00:00.000Z",
    days: [{
      id: "d1",
      date: "2026-01-13",
      dayType: "shoot",
      events: [{
        id: "e1", intakeId: "i1", kind: "shoot", company: "Example Co", startAt: "", endAt: "", location: "", mapUrl: "",
        contactName: "", contactPhone: "", intervieweeName: "", intervieweeLinkedIn: "", questions: ["Q1"],
        editorNotes: [{ id: "n1", body: NOTE, author: "Traveller", createdAt: "2026-01-13T18:00:00.000Z" }],
      }],
    }],
  }
}

test("H3: a viewer's itinerary carries no editor notes; the shoot itself is unchanged", () => {
  const original = itinerary()
  const out = itineraryForReader(original, false)
  assert.ok(!JSON.stringify(out).includes(NOTE), "a note's text reached the viewer's payload")
  const shoot = out.days[0].events[0]
  assert.equal(shoot.kind, "shoot")
  if (shoot.kind === "shoot") {
    assert.deepEqual(shoot.editorNotes, [])
    assert.deepEqual(shoot.questions, ["Q1"])
  }
  assert.ok(JSON.stringify(original).includes(NOTE), "the stored itinerary was changed")
})

test("H3: the traveller and 434 staff keep the notes", () => {
  const out = itineraryForReader(itinerary(), true)
  assert.ok(JSON.stringify(out).includes(NOTE))
})

test("H3: the page and the API load the itinerary with the viewer's note permission", () => {
  assert.match(read("lib/travel/itinerary.ts"), /canReadEditorNotes: boolean,\n\): Promise/, "the loader's permission is optional")
  assert.match(read("lib/travel/itinerary.ts"), /return itineraryForReader\(/)
  const page = read("app/travel/[project]/[traveler]/page.tsx")
  assert.match(page, /const readsNotes = canReadEditorNotes\(viewer\)/)
  assert.match(page, /loadTravelItinerary\(projectSlug, travelerSlug, readsNotes\)/)
  const api = read("app/api/travel/[project]/[traveler]/route.ts")
  assert.match(api, /loadTravelItinerary\(projectSlug, travelerSlug, canReadEditorNotes\(viewer\)\)/)
})

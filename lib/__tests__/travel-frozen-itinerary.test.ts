/**
 * Offline. A finished trip's itinerary is frozen in Firestore (security log TRV-1): stored exactly as the page renders
 * it, written once and never overwritten, and read from Firestore only. The fixture is invented.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import {
  FINAL_ITINERARY_ID,
  ITINERARY_SUBCOLLECTION,
  freezeItineraryIfAbsent,
  getFrozenItinerary,
  invalidateTravelItinerariesCache,
  itineraryCounts,
  normalizeFrozenItinerary,
} from "../firestore-travel-itineraries"
import { buildStagingSeed, SEED_TRAVEL_PROJECT } from "../staging/seed"
import type { TravelDay } from "../travel/types"

const ROOT = join(__dirname, "..", "..")
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")

const seedDays = () => {
  const doc = buildStagingSeed({ origin: "https://preview.example.test" }).find((d) => d.collection === `travel_projects/${SEED_TRAVEL_PROJECT}/itinerary`)!
  return doc.data.days as TravelDay[]
}

/** A Firestore stand-in with create() semantics: a second create on the same path fails with ALREADY_EXISTS. */
function fakeDb() {
  const store = new Map<string, Record<string, unknown>>()
  let creates = 0
  const docRef = (path: string) => ({
    path,
    collection: (name: string) => ({ doc: (id: string) => docRef(`${path}/${name}/${id}`) }),
    async get() { const data = store.get(path); return { exists: !!data, id: path.split("/").pop(), data: () => data } },
    async create(data: Record<string, unknown>) {
      creates++
      if (store.has(path)) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 })
      store.set(path, data)
    },
  })
  const db = { collection: (name: string) => ({ doc: (id: string) => docRef(`${name}/${id}`) }) }
  return { db: db as unknown as FirebaseFirestore.Firestore, store, creates: () => creates }
}

test("a frozen itinerary reads back exactly as it was written", async () => {
  invalidateTravelItinerariesCache()
  const f = fakeDb()
  const days = seedDays()
  const { created, frozen } = await freezeItineraryIfAbsent({ projectSlug: "example-trip", source: "airtable", days, now: new Date("2026-11-30T12:00:00Z") }, f.db)
  assert.equal(created, true)
  assert.deepEqual(frozen.days, days, "the normalized shape is the page's shape: nothing dropped, nothing added")
  assert.ok(f.store.has(`travel_projects/example-trip/${ITINERARY_SUBCOLLECTION}/${FINAL_ITINERARY_ID}`))
  invalidateTravelItinerariesCache()
  const back = await getFrozenItinerary("example-trip", f.db)
  assert.deepEqual(back, { projectSlug: "example-trip", frozenAt: "2026-11-30T12:00:00.000Z", source: "airtable", days })
})

test("the freeze is written once and never overwritten", async () => {
  invalidateTravelItinerariesCache()
  const f = fakeDb()
  const days = seedDays()
  await freezeItineraryIfAbsent({ projectSlug: "example-trip", source: "airtable", days, now: new Date("2026-11-30T12:00:00Z") }, f.db)
  const second = await freezeItineraryIfAbsent({ projectSlug: "example-trip", source: "airtable", days: [], now: new Date("2026-12-01T12:00:00Z") }, f.db)
  assert.equal(second.created, false)
  assert.equal(second.frozen.frozenAt, "2026-11-30T12:00:00.000Z")
  assert.deepEqual(second.frozen.days, days)
  assert.equal(f.creates(), 2)
})

test("a slug from a URL that is not a plain slug never reads or writes", async () => {
  const f = fakeDb()
  assert.equal(await getFrozenItinerary("../x", f.db), null)
  await assert.rejects(freezeItineraryIfAbsent({ projectSlug: "A B", source: "airtable", days: [] }, f.db), /not a travel project slug/)
  assert.equal(f.creates(), 0)
})

test("normalizing fills defaults and drops what the page cannot render", () => {
  const n = normalizeFrozenItinerary("p", {
    days: [
      { id: "d1", date: "2026-01-01", events: [{ id: "e1", kind: "shoot" }, { id: "e2", kind: "boat" }, { kind: "flight" }] },
      { id: "", date: "2026-01-02" },
    ],
  })
  assert.equal(n.days.length, 1)
  assert.equal(n.days[0].dayType, "")
  assert.equal(n.days[0].events.length, 1)
  const shoot = n.days[0].events[0]
  assert.equal(shoot.kind, "shoot")
  if (shoot.kind === "shoot") {
    assert.equal(shoot.intakeId, "e1")
    assert.deepEqual(shoot.questions, [])
    assert.deepEqual(shoot.editorNotes, [])
  }
  assert.equal(n.frozenAt, "")
})

test("counts, never contents, are what a log carries", () => {
  assert.deepEqual(itineraryCounts(seedDays()), { days: 2, flights: 1, hotels: 1, shoots: 1, editorNotes: 1 })
})

test("the page and the itinerary API read Firestore only; no Airtable path or token remains", () => {
  for (const p of ["app/travel/[project]/[traveler]/page.tsx", "app/api/travel/[project]/[traveler]/route.ts", "lib/travel/itinerary.ts"]) {
    const src = read(p)
    assert.ok(!/from "[^"]*airtable"|getTravelItinerary|api\.airtable\.com/.test(src), `${p} has no Airtable read`)
  }
  assert.ok(read("lib/travel/itinerary.ts").includes("getFrozenItinerary"))
  for (const gone of ["lib/travel/airtable.ts", "lib/travel/extracted.ts", "app/api/travel/[project]/[traveler]/editor-notes/route.ts"]) {
    assert.equal(existsSync(join(ROOT, gone)), false, `${gone} is removed`)
  }
  // No tracked file reads the token (the name is split so this test does not find itself).
  const grep = spawnSync("git", ["grep", "-l", ["AIRTABLE", "TOKEN"].join("_")], { cwd: ROOT, encoding: "utf8" })
  assert.equal(grep.stdout.trim(), "", "nothing tracked names the token")
})

/**
 * Offline. Progress towards a brand's yearly goal goes to the people allowed to make deals (TSK-179; founder, 2026-12-27:
 * without it staff "would not be able to understand how close they were to an overall goal"; lib/deal-goals.ts). The
 * permission is "deals" on the roster, read by the real lib/auth.ts over an in-memory Firestore, and nobody holds it until
 * it is granted. Every name, address and figure is invented.
 */
import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import type { BrandGoal } from "../../components/crm/types"
import type { User } from "../session-cookie"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"

process.env.ADMIN_FOUNDER_EMAIL = "founder@example.test"
process.env.ADMIN_OWNER_EMAILS = "owner@example.test"

const load = createRequire(__filename)
const world = installMemoryFirestore(load)
const { canMakeDeals, rosterCanMakeDeals, DEALS_PERMISSION } = load("../auth") as typeof import("../auth")
const { goalsForViewer } = load("../deal-goals") as typeof import("../deal-goals")
const crm = load("../firestore-crm") as typeof import("../firestore-crm")

const person = (name: string, role: User["role"]): User => ({ email: `${name}@example.test`, name: `Invented ${name}`, role, emailVerified: true })
const SELLER = person("seller", "crm_only")
const HELPER = person("helper", "crm_only")
const PLAIN = person("plain", "full_admin")
const NOW = new Date("2027-03-01T18:00:00.000Z")
const IN_YEAR = "2027-02-10T18:00:00.000Z"
const LAST_YEAR = "2026-11-10T18:00:00.000Z"

const TARGET = 200000 // canon: invented figure
const OWN = 31000 // canon: invented figure
const THEIRS = 43500 // canon: invented figure
const EARLIER = 88000 // canon: invented figure
const PERCENT = 37 // (31,000 + 43,500) of 200,000 is 37.25. canon: invented figure

let db: MemoryFirestore
const member = (who: User, fields: Record<string, unknown>) => db.docs.set(`crm_team_members/${who.name}`, { email: who.email, name: who.name, role: who.role, isActive: true, ...fields })
const win = (id: string, fields: Record<string, unknown>) =>
  db.docs.set(`crm_clients/${id}`, { name: "Dana Example", title: id, status: "prospect", brand: "434 Media", is_opportunity: true, disposition: "closed_won", archived_at: IN_YEAR, created_at: IN_YEAR, updated_at: IN_YEAR, ...fields })
beforeEach(() => {
  db = world.reset()
  crm.invalidateCache()
  db.docs.set("crm_brand_goals/434 Media", { brand: "434 Media", annualGoal: TARGET })
  member(SELLER, { permissions: ["deals"] })
  member(HELPER, { permissions: ["deals"] })
  member(PLAIN, { permissions: ["content"] })
  win("own", { pitch_value: OWN, created_by: SELLER.email })
  win("theirs", { pitch_value: THEIRS, created_by: "someone@example.test", assigned_to: SELLER.email })
  win("own, last year", { pitch_value: EARLIER, created_by: SELLER.email, archived_at: LAST_YEAR })
  win("own, still open", { pitch_value: EARLIER, created_by: SELLER.email, disposition: "proposal" })
})
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { error, warn } = console
  Object.assign(console, { error: () => {}, warn: () => {} })
  try {
    return await run()
  } finally {
    Object.assign(console, { error, warn })
  }
}
const goalOf = (goals: BrandGoal[], brand = "434 Media") => goals.find((g) => g.brand === brand) as BrandGoal

test("the permission is held by grant alone: named on an active record, whatever the role", () => {
  assert.equal(DEALS_PERMISSION, "deals")
  assert.equal(rosterCanMakeDeals({ role: "crm_only", isActive: true, permissions: ["deals"] }), true)
  assert.equal(rosterCanMakeDeals({ role: "crm_only", permissions: ["content", "deals"] }), true)
  assert.equal(rosterCanMakeDeals({ role: "crm_super_admin", isActive: true, permissions: ["deals"] }), true)
  for (const data of [
    { role: "crm_super_admin", isActive: true },
    { role: "crm_super_admin", isActive: true, permissions: ["content"] },
    { role: "full_admin", isActive: true },
    { role: "full_admin", isActive: true, permissions: ["content"] },
    { role: "crm_only", isActive: false, permissions: ["deals"] },
    { role: "crm_super_admin", isActive: false, permissions: ["deals"] },
    { role: "crm_only", isActive: true, permissions: "deals" },
    { role: "crm_only", isActive: true, permissions: ["Deals", "deal"] },
  ]) assert.equal(rosterCanMakeDeals(data), false, JSON.stringify(data))
})

test("a failed roster read, no record and no address grant nothing", () => quietly(async () => {
  assert.equal(await canMakeDeals(SELLER.email), true)
  assert.equal(await canMakeDeals("SELLER@example.test"), true)
  assert.equal(await canMakeDeals(PLAIN.email), false)
  assert.equal(await canMakeDeals("nobody@example.test"), false)
  for (const none of [undefined, null, ""]) assert.equal(await canMakeDeals(none), false)
  const collection = db.collection.bind(db)
  db.collection = (name: string) => {
    if (name === "crm_team_members") throw new Error("the roster could not be read")
    return collection(name)
  }
  assert.equal(await canMakeDeals(SELLER.email), false)
  const goals = await goalsForViewer(SELLER, NOW)
  assert.equal(goalOf(goals).annualGoal, TARGET)
  assert.ok(goals.every((g) => !("progress" in g)), "the goals alone")
}))

test("a super admin and a configured owner are sent progress only when it is granted to them", () => quietly(async () => {
  for (const who of [person("super", "crm_super_admin"), person("owner", "full_admin"), person("owner", "crm_super_admin")]) {
    const label = `${who.email} as ${who.role}`
    member(who, { permissions: ["content"] })
    assert.equal(await canMakeDeals(who.email), false, label)
    const without = await goalsForViewer(who, NOW)
    assert.equal(goalOf(without).annualGoal, TARGET, label)
    assert.ok(without.every((g) => !("progress" in g)), label)
    member(who, { permissions: ["content", "deals"] })
    assert.deepEqual(goalOf(await goalsForViewer(who, NOW)).progress, { percent_won: PERCENT }, label)
  }
  db.docs.delete("crm_team_members/Invented owner")
  assert.equal(await canMakeDeals("owner@example.test"), false, "an owner with no roster record")
}))

test("two roster records for one address grant nothing, and neither does a deactivated one", () => quietly(async () => {
  db.docs.set("crm_team_members/second", { email: SELLER.email, name: "Invented second", role: "crm_only", isActive: true, permissions: ["deals"] })
  assert.equal(await canMakeDeals(SELLER.email), false)
  assert.ok((await goalsForViewer(SELLER, NOW)).every((g) => !("progress" in g)), "the goals alone")
  db.docs.delete("crm_team_members/second")
  assert.equal(await canMakeDeals(SELLER.email), true, "one record again")
  member(SELLER, { permissions: ["deals"], isActive: false })
  assert.equal(await canMakeDeals(SELLER.email), false)
}))

test("a holder is sent the target, the whole percent won this year and their own wins, and nothing else", () => quietly(async () => {
  const goals = await goalsForViewer(SELLER, NOW)
  assert.deepEqual(goalOf(goals).progress, { percent_won: PERCENT, own_won: OWN })
  assert.equal(goalOf(goals).annualGoal, TARGET)
  for (const g of goals.filter((x) => x.brand !== "434 Media")) assert.deepEqual(g.progress, { percent_won: 0 }, g.brand)
  // Neither the brand's total nor anyone else's amount is anywhere in the answer, nor last year's or open ones.
  const raw = JSON.stringify(goals)
  for (const hidden of [OWN + THEIRS, THEIRS, EARLIER, OWN + EARLIER]) assert.ok(!raw.includes(String(hidden)), String(hidden))
  // Someone with no wins of their own gets the percent alone: no field, not a zero.
  assert.deepEqual(goalOf(await goalsForViewer(HELPER, NOW)).progress, { percent_won: PERCENT })
}))

test("the percent is a whole number, stops at 100, and starts again with the Central-time year", () => quietly(async () => {
  win("large", { pitch_value: TARGET * 3 })
  crm.invalidateCache()
  assert.equal(goalOf(await goalsForViewer(SELLER, NOW)).progress?.percent_won, 100)
  assert.deepEqual(goalOf(await goalsForViewer(SELLER, new Date("2028-01-01T05:59:00.000Z"))).progress, { percent_won: 100, own_won: OWN }, "still December 31 in San Antonio")
  assert.deepEqual(goalOf(await goalsForViewer(SELLER, new Date("2028-01-01T06:00:00.000Z"))).progress, { percent_won: 0 })
}))

test("without the permission, and for the founder, the goals come alone", () => quietly(async () => {
  for (const session of [PLAIN, person("nobody", "intern"), person("founder", "crm_super_admin")]) {
    const goals = await goalsForViewer(session, NOW)
    assert.equal(goalOf(goals).annualGoal, TARGET, session.email)
    assert.ok(goals.every((g) => !("progress" in g)), session.email)
  }
}))

test("when the deals cannot be read a holder gets an error, not a goal at 0%", () => quietly(async () => {
  const collection = db.collection.bind(db)
  // Over quota is the second case: a plain list read answers that with an empty list (lib/firestore-crm.ts).
  for (const failure of [new Error("the deals could not be read"), Object.assign(new Error("RESOURCE_EXHAUSTED"), { code: 8 })]) {
    db.collection = (name: string) => {
      if (name === "crm_clients") throw failure
      return collection(name)
    }
    await assert.rejects(goalsForViewer(SELLER, NOW), /Failed to fetch from collection: crm_clients/)
  }
}))

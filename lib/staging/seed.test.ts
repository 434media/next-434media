/**
 * Offline. The staging fixtures for the walkthrough (TSK-86): the walkthrough's records (lib/staging/walkthrough-seed.ts)
 * are made up, marked and keyed like the rest of the seed, and the test accounts (lib/staging/walkthrough-accounts.ts)
 * carry no address or password in this repository. lib/__tests__/preview-auth.test.ts covers the staging guard and the
 * base seed; this covers what TSK-86 adds, and the whole seed's addresses, phones, ids and marks together.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SEED_MARK, buildStagingSeed, type SeedDoc } from "./seed"
import { buildWalkthroughSeed } from "./walkthrough-seed"
import {
  WALKTHROUGH_ACCOUNTS,
  WALKTHROUGH_MARK,
  WALKTHROUGH_PASSWORD_MIN,
  credentialProblem,
  walkthroughAccount,
  walkthroughRosterRecord,
} from "./walkthrough-accounts"

const NOW = new Date("2026-12-18T12:00:00Z")
const walk = buildWalkthroughSeed({ now: NOW })
const all: SeedDoc[] = [...buildStagingSeed({ origin: "https://preview.example.test", now: NOW }), ...walk]

/** Every string anywhere inside a value. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value && typeof value === "object") return Object.values(value).flatMap(strings)
  return []
}

// Ids that are not `seed-`, each for a stated reason: an email claim is keyed by its address's hash, and a frozen
// itinerary is always `final` under its project. `icp_base/base` is allowed by name: it is the key the Firestore reader
// looks up (TSK-130, next-434media#434), so it is never renamed or given the seed- prefix.
function exemptId(d: SeedDoc): boolean {
  return d.collection === "crm_person_emails" || d.collection.endsWith("/itinerary") || (d.collection === "icp_base" && d.id === "base")
}

test("every address in the seed is on example.com, every phone a 555 number", () => {
  const text = all.flatMap((d) => strings(d.data)).join("\n")
  const addresses = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []
  assert.ok(addresses.length > 0)
  for (const a of addresses) assert.match(a, /@example\.com$/, `only reserved example.com addresses: ${a}`)
  const phones = text.match(/\(?\d{3}\)?[ .-]?\d{3}-\d{4}/g) ?? []
  assert.ok(phones.length > 0)
  for (const p of phones) assert.match(p, /\(?\d{3}\)?[ .-]?555-\d{4}/, `only 555 numbers: ${p}`)
})

test("every seed record is marked, and every id starts seed- unless it says why not", () => {
  for (const d of all) {
    assert.equal(d.data.seed, SEED_MARK, `${d.collection}/${d.id} is marked`)
    if (!exemptId(d)) assert.match(d.id, /^seed-/, `${d.collection}/${d.id}`)
  }
  for (const d of walk) assert.match(d.id, /^seed-walk-/, `walkthrough records are seed-walk-: ${d.collection}/${d.id}`)
})

test("the walkthrough seed adds no record id the base seed already uses", () => {
  const base = new Set(buildStagingSeed({ origin: "https://preview.example.test", now: NOW }).map((d) => `${d.collection}/${d.id}`))
  for (const d of walk) assert.ok(!base.has(`${d.collection}/${d.id}`), `${d.collection}/${d.id}`)
  const keys = walk.map((d) => `${d.collection}/${d.id}`)
  assert.equal(new Set(keys).size, keys.length, "no duplicate walkthrough record")
})

test("the walkthrough seed is the same on every run, so a second run overwrites the first", () => {
  assert.deepEqual(buildWalkthroughSeed({ now: NOW }), walk)
})

test("the walkthrough accounts: one per role and one with none, names unique, no address or password in the code", () => {
  const roles = WALKTHROUGH_ACCOUNTS.map((a) => a.role)
  assert.deepEqual(roles, ["crm_super_admin", "full_admin", "crm_only", "intern", null])
  for (const field of ["key", "name", "emailEnv", "passwordEnv"] as const) {
    const values = WALKTHROUGH_ACCOUNTS.map((a) => a[field])
    assert.equal(new Set(values).size, values.length, `${field} is unique`)
  }
  for (const a of WALKTHROUGH_ACCOUNTS) {
    assert.match(a.emailEnv, /^STAGING_WALK_[A-Z]+_EMAIL$/)
    assert.match(a.passwordEnv, /^STAGING_WALK_[A-Z]+_PASSWORD$/)
    if (a.role) assert.match(a.rosterId ?? "", /^seed-walk-/)
    else assert.equal(a.rosterId, null)
  }
  // The module and the script hold names and roles only. An address in either would be public.
  for (const file of ["lib/staging/walkthrough-accounts.ts", "scripts/staging/accounts.ts"]) {
    const src = readFileSync(join(__dirname, "..", "..", file), "utf8")
    assert.doesNotMatch(src, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/, `${file} holds no address`)
  }
})

test("a roster record is exactly what sign-in reads: one active record with the account's role, and no password", () => {
  const crm = walkthroughAccount("crm")
  const rec = walkthroughRosterRecord(crm, "  Walk.CRM@Example.com ", NOW.toISOString())
  assert.deepEqual(rec, { seed: WALKTHROUGH_MARK, name: crm.name, email: "walk.crm@example.com", role: "crm_only", isActive: true, created_at: NOW.toISOString(), updated_at: NOW.toISOString() })
  assert.throws(() => walkthroughRosterRecord(walkthroughAccount("unrostered"), "x@example.com", NOW.toISOString()), /no roster record/)
})

test("typed values are checked without being echoed", () => {
  assert.equal(credentialProblem("email", "walk@example.com"), null)
  assert.match(credentialProblem("email", "not an address") ?? "", /not an email address/)
  assert.equal(credentialProblem("password", "x".repeat(WALKTHROUGH_PASSWORD_MIN)), null)
  const short = "secret-value"
  const problem = credentialProblem("password", short) ?? ""
  assert.match(problem, /at least/)
  assert.ok(!problem.includes(short), "the problem never quotes the value")
  assert.match(credentialProblem("password", "has a space in it, long enough") ?? "", /spaces/)
})

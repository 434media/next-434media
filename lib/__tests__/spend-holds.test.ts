/**
 * Offline. Review 2026-12-09, M10: the generate-asset cap is checked and held in one transaction, so concurrent videos
 * cannot all pass a cap whose spend is recorded minutes later; failed paid calls that may have been billed are recorded.
 *
 * The hold store is in memory, with transactions run one at a time as Firestore serializes them on one document.
 * Run: tsx --test lib/__tests__/spend-holds.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { HOLD_STALE_MS, failureMayBeBilled, liveHolds, reserveSpend, settleSpend, type HoldStore, type SpendHold } from "../spend-holds"

const ROOT = join(__dirname, "..", "..")

function memoryStore(): HoldStore & { docs: Map<string, SpendHold[]> } {
  const docs = new Map<string, SpendHold[]>()
  let chain: Promise<unknown> = Promise.resolve()
  return {
    docs,
    transact(capId, fn) {
      const run = chain.then(async () => {
        await new Promise((r) => setImmediate(r))
        const out = fn(docs.get(capId) ?? [])
        if (out.holds) docs.set(capId, out.holds)
        return out.result
      })
      chain = run.catch(() => {})
      return run
    },
  }
}

const NOW = Date.parse("2026-12-09T20:00:00Z")
const hold = (id: string, usd: number, at = NOW): SpendHold => ({ id, usd, at })

test("M10: two concurrent videos at $9 of a $10 cap: one is held, the other refused", async () => {
  const store = memoryStore()
  const [a, b] = await Promise.all([
    reserveSpend(store, "asset-generate", 9, hold("v1", 1.5), 10),
    reserveSpend(store, "asset-generate", 9, hold("v2", 1.5), 10),
  ])
  assert.deepEqual([a.ok, b.ok].sort(), [false, true])
  const refused = a.ok ? b : a
  assert.equal(!refused.ok && refused.code, "monthly-cap")
  assert.equal(store.docs.get("asset-generate")?.length, 1)
})

test("M10: under the cap, holds add up; settling frees the room; an unreadable spend refuses", async () => {
  const store = memoryStore()
  assert.equal((await reserveSpend(store, "asset-generate", 2, hold("a", 3), 10)).ok, true)
  assert.equal((await reserveSpend(store, "asset-generate", 2, hold("b", 3), 10)).ok, true)
  assert.equal((await reserveSpend(store, "asset-generate", 2, hold("c", 3), 10)).ok, true, "2 + 6 is under 10: over by one run at most")
  assert.equal((await reserveSpend(store, "asset-generate", 2, hold("d", 3), 10)).ok, false, "2 + 9 + 3 held")
  await settleSpend(store, "asset-generate", "a", NOW)
  await settleSpend(store, "asset-generate", "b", NOW)
  assert.equal((await reserveSpend(store, "asset-generate", 2, hold("e", 3), 10)).ok, true)
  const unreadable = await reserveSpend(store, "asset-generate", null, hold("f", 0.1), 10)
  assert.equal(!unreadable.ok && unreadable.code, "cap-unreadable")
})

test("M10: a hold left by a run that died lapses, so it cannot lock the cap", () => {
  const held = [hold("old", 5, NOW - HOLD_STALE_MS), hold("new", 1, NOW - 1000), { id: "bad", usd: Number.NaN, at: NOW } as SpendHold]
  assert.deepEqual(liveHolds(held, NOW).map((h) => h.id), ["new"])
  assert.deepEqual(liveHolds(undefined, NOW), [])
})

test("M10: a failure that may have been billed is recorded; a refusal before any work is not", () => {
  for (const s of [undefined, 408, 500, 502, 504]) assert.equal(failureMayBeBilled(s), true, String(s))
  for (const s of [400, 401, 402, 404, 429]) assert.equal(failureMayBeBilled(s), false, String(s))
})

test("M10: generate-asset holds before the call and settles after it, on every path", () => {
  const route = readFileSync(join(ROOT, "app/api/admin/crm/generate-asset/route.ts"), "utf8")
  assert.doesNotMatch(route, /checkMonthCap\(/)
  const reserve = route.indexOf('reserveMonthCap("asset-generate", holdId, estimateUsd)')
  assert.ok(reserve > 0 && reserve < route.indexOf("generateAsset({ modelId, prompt, sourceImageUrls, aspectRatio })"), "held before the image call")
  assert.ok(reserve < route.indexOf("createGenerationJob({"), "held before the video job")
  // Image: settle in finally; video: settle in after()'s finally, and when the job cannot be created.
  assert.equal(route.match(/await settleMonthCap\("asset-generate", holdId\)/g)?.length, 3)
  assert.match(route, /if \(result\.ok \|\| failureMayBeBilled\(result\.status\)\) await record\(\)/)
  assert.match(route, /if \(result\.ok \|\| failureMayBeBilled\(result\.status\)\) await recordAssetCost\(task, modelId, estimateUsd\)/)
})

/**
 * Offline. Review 2026-12-09, M9: a model call's cost is always recorded, and never as $0 when it is unknown, so the
 * spend caps and the daily guard never read low (spend guards "Each fails closed").
 *
 * - No billed figure and no price: counted at a conservative per-token rate; no usage at all: a fixed floor.
 * - A failed generate, a stream that errors, a stream the reader cancels, and a stream that never starts: each recorded
 *   once.
 * - A ledger write that fails is kept, counted in the day's spend the guard reads, and written again with the next call.
 *
 * The middleware is driven directly with fake doGenerate/doStream; no Gateway, no Firestore.
 * Run: tsx --test lib/__tests__/engine-cost-recording.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { guardMiddleware } from "../engine/guard"
import { UNKNOWN_CALL_USD, UNKNOWN_PRICE_PER_TOKEN, countedUsd } from "../engine/cost"
import { UnrecordedCosts } from "../engine/unrecorded-costs"
import type { CallCostRecord } from "../engine/cost-ledger"

const MODEL = { modelId: "anthropic/claude-haiku-5.5" }
const tick = () => new Promise((r) => setTimeout(r, 5))

function setup() {
  const records: CallCostRecord[] = []
  const mw = guardMiddleware({ record: async (r) => { records.push(r) }, prices: async () => null, now: () => new Date("2026-12-09T12:00:00Z") })
  return { records, mw }
}

const streamOf = (parts: unknown[], failAfter?: Error) =>
  new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(p)
      if (failAfter) c.error(failAfter)
      else c.close()
    },
  })

test("M9: an unknown cost is counted high, never $0", () => {
  assert.deepEqual(countedUsd({ input: 10, output: 5 }, 0.002), { usd: 0.002 }, "billed wins")
  assert.deepEqual(countedUsd({ input: 10, output: 5 }, undefined, 0.001), { usd: 0.001 }, "then list")
  const est = countedUsd({ input: 100_000, output: 10_000 })
  assert.equal(est.estimate, "no_price")
  assert.equal(est.usd, Math.round((100_000 * UNKNOWN_PRICE_PER_TOKEN.input + 10_000 * UNKNOWN_PRICE_PER_TOKEN.output) * 1e8) / 1e8)
  assert.deepEqual(countedUsd({}), { usd: UNKNOWN_CALL_USD, estimate: "no_usage" })
  assert.ok(countedUsd({ input: 1, output: 1 }).usd >= UNKNOWN_CALL_USD, "a tiny unpriced call still counts the floor")
})

test("M9: a call with usage but no price records an estimate; a failed generate records the floor", async () => {
  const { records, mw } = setup()
  await mw.wrapGenerate!({
    doGenerate: async () => ({ usage: { inputTokens: 2000, outputTokens: 500 } }) as never,
    doStream: (async () => { throw new Error("unused") }) as never,
    model: MODEL as never,
    params: {} as never,
  })
  assert.equal(records.length, 1)
  assert.ok(records[0].usd > 0)
  assert.equal(records[0].estimate, "no_price")
  await assert.rejects(
    async () => {
      await mw.wrapGenerate!({
        doGenerate: async () => { throw new Error("gateway 502") },
        doStream: (async () => { throw new Error("unused") }) as never,
        model: MODEL as never,
        params: {} as never,
      })
    },
    /502/,
  )
  assert.equal(records.length, 2)
  assert.equal(records[1].usd, UNKNOWN_CALL_USD)
  assert.match(records[1].error ?? "", /502/)
})

async function runStream(mw: ReturnType<typeof guardMiddleware>, source: () => Promise<{ stream: ReadableStream }>) {
  return (await mw.wrapStream!({
    doStream: source as never,
    doGenerate: (async () => { throw new Error("unused") }) as never,
    model: MODEL as never,
    params: {} as never,
  })) as unknown as { stream: ReadableStream }
}

test("M9: a stream that finishes is recorded once with its usage", async () => {
  const { records, mw } = setup()
  const out = await runStream(mw, async () => ({ stream: streamOf([{ type: "text-delta", delta: "hi" }, { type: "finish", usage: { inputTokens: 10, outputTokens: 2 } }]) }))
  const reader = out.stream.getReader()
  while (!(await reader.read()).done) {}
  await tick()
  assert.equal(records.length, 1)
  assert.equal(records[0].tokens.input, 10)
  assert.equal(records[0].error, undefined)
})

test("M9: a stream that errors is recorded, with the error and the floor", async () => {
  const { records, mw } = setup()
  const out = await runStream(mw, async () => ({ stream: streamOf([{ type: "text-delta", delta: "hi" }], new Error("socket hang up")) }))
  const reader = out.stream.getReader()
  await assert.rejects(async () => { while (!(await reader.read()).done) {} }, /socket hang up/)
  await tick()
  assert.equal(records.length, 1)
  assert.match(records[0].error ?? "", /socket hang up/)
  assert.equal(records[0].usd, UNKNOWN_CALL_USD)
})

test("M9: a stream with an error part, or one the reader cancels, is recorded once", async () => {
  const a = setup()
  const errored = await runStream(a.mw, async () => ({ stream: streamOf([{ type: "error", error: new Error("overloaded") }]) }))
  const r1 = errored.stream.getReader()
  while (!(await r1.read()).done) {}
  await tick()
  assert.equal(a.records.length, 1)
  assert.match(a.records[0].error ?? "", /overloaded/)

  const b = setup()
  const endless = new ReadableStream({ pull(c) { c.enqueue({ type: "text-delta", delta: "." }) } })
  const cancelled = await runStream(b.mw, async () => ({ stream: endless }))
  const r2 = cancelled.stream.getReader()
  await r2.read()
  await r2.cancel("client went away")
  await tick()
  assert.equal(b.records.length, 1)
  assert.equal(b.records[0].usd, UNKNOWN_CALL_USD)
})

test("M9: a stream that never starts is recorded", async () => {
  const { records, mw } = setup()
  await assert.rejects(runStream(mw, async () => { throw new Error("connect ECONNREFUSED") }), /ECONNREFUSED/)
  await tick()
  assert.equal(records.length, 1)
  assert.equal(records[0].usd, UNKNOWN_CALL_USD)
})

test("M9: a failed ledger write is counted in the day's spend and written again; never dropped", () => {
  const q = new UnrecordedCosts()
  const rec = (usd: number, at = "2026-12-09T10:00:00Z", property?: string): CallCostRecord =>
    ({ at, task: "t", kind: "k", model: "m", tokens: {}, usd, ...(property ? { property } : {}) }) as CallCostRecord
  q.add(rec(1.5, undefined, "MilCityUSA"))
  q.add(rec(2, "2026-12-08T10:00:00Z"))
  const spend = q.addTo({ totalUsd: 3, byProperty: { MilCityUSA: 1 } }, "2026-12-09")
  assert.equal(spend.totalUsd, 4.5, "only that day's unrecorded calls")
  assert.equal(spend.byProperty.MilCityUSA, 2.5, "the property's spend includes it")
  // The retry takes them all; one that fails again goes back through add.
  const again = q.take()
  assert.equal(again.length, 2)
  assert.equal(q.size, 0)
  // Past MAX, the oldest leaves the retry but its dollars stay counted.
  for (let i = 0; i < UnrecordedCosts.MAX + 1; i++) q.add(rec(1))
  assert.equal(q.size, UnrecordedCosts.MAX)
  assert.equal(q.addTo({ totalUsd: 0, byProperty: {} }, "2026-12-09").totalUsd, UnrecordedCosts.MAX + 1)
})

test("M9: the ledger keeps a failed write, counts it in readDaySpend, and retries it before the next record", async () => {
  const { readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const src = readFileSync(join(__dirname, "..", "engine", "cost-ledger.ts"), "utf8")
  assert.match(src, /for \(const earlier of unrecordedCosts\.take\(\)\) await writeWithRetry\(earlier\)/)
  assert.match(src, /unrecordedCosts\.add\(rec\)/)
  assert.match(src, /return unrecordedCosts\.addTo\(/)
  const guard = readFileSync(join(__dirname, "..", "engine", "guard.ts"), "utf8")
  assert.doesNotMatch(guard, /billedUsd \?\? listUsd \?\? 0/)
})

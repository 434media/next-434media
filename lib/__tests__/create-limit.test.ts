/**
 * Offline. Security log SW-26 (register TSK-14; the founder's "add Create limit", 2026-12-03): a per-person limit on the
 * Create table's paid actions, Human+ (generate-copy) and Run job (create-run), on Generate's CP-8 pattern.
 *
 * The store is in memory, with transactions run one at a time as Firestore serializes them on one document.
 * Run: tsx --test lib/__tests__/create-limit.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CREATE_LIMITS, createLimitDecision, createLimitDocId, endCreate, startCreate, type CreateLimitStore } from "../content-pipeline/create-limit"
import { CREATE_LIMIT_UNREADABLE, beginCreateRun } from "../firestore-create-limit"

const ROOT = join(__dirname, "..", "..")
const NOW = Date.parse("2026-12-09T20:00:00Z")
const MIN = 60_000

function memoryStore(): CreateLimitStore & { docs: Map<string, unknown> } {
  const docs = new Map<string, unknown>()
  let chain: Promise<unknown> = Promise.resolve()
  return {
    docs,
    transact(docId, fn) {
      const run = chain.then(async () => {
        await new Promise((r) => setImmediate(r))
        const out = fn(docs.get(docId))
        if (out.record) docs.set(docId, out.record)
        return out.result
      })
      chain = run.catch(() => {})
      return run
    },
  }
}

test("SW-26: the proposed values", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(CREATE_LIMITS).map(([k, v]) => [k, [v.maxRunning, v.perHour, v.perDay]])),
    { "generate-copy": [3, 30, 100], "create-run": [2, 20, 60] },
  )
  // A run is no longer counted as going once past its route's maxDuration (generate-copy 300 s, create-run 800 s).
  assert.ok(CREATE_LIMITS["generate-copy"].staleMs > 300_000)
  assert.ok(CREATE_LIMITS["create-run"].staleMs > 800_000)
})

test("SW-26: presses at once beyond the running limit are refused; the record is per person", async () => {
  const store = memoryStore()
  const out = await Promise.all([1, 2, 3, 4, 5].map((i) => startCreate(store, "generate-copy", "a@example.com", `k${i}`, `r${i}`, NOW)))
  assert.equal(out.filter((r) => r === null).length, 3)
  assert.match(out.find((r) => r !== null) ?? "", /Human\+: 3 runs you started are still going/)
  // Someone else is not affected.
  assert.equal(await startCreate(store, "generate-copy", "b@example.com", "k", "rb", NOW), null)
  // One ends: one more may start.
  await endCreate(store, "generate-copy", "a@example.com", "r1", NOW + MIN)
  assert.equal(await startCreate(store, "generate-copy", "a@example.com", "k9", "r9", NOW + MIN), null)
  assert.ok(!createLimitDocId("generate-copy", "A@Example.com ").includes("@"), "no address in a document id")
  assert.equal(createLimitDocId("generate-copy", "A@Example.com "), createLimitDocId("generate-copy", "a@example.com"))
})

test("SW-26: the hourly and daily limits, with the wait in words", () => {
  const limit = { ...CREATE_LIMITS["create-run"], maxRunning: 99 }
  const hour = { starts: Array.from({ length: 20 }, (_, i) => ({ key: `row${i}`, at: NOW - 50 * MIN + i * MIN })), running: [] }
  const r = createLimitDecision("create-run", hour, "row-new", "x", NOW, limit)
  assert.ok("refused" in r)
  assert.match((r as { refused: string }).refused, /Run job: you have started 20 in the last hour\. Try again in 10 minutes\./)
  const day = { starts: Array.from({ length: 60 }, (_, i) => ({ key: `row${i}`, at: NOW - 23 * 60 * MIN + i * 2 * MIN })), running: [] }
  const d = createLimitDecision("create-run", day, "row-new", "x", NOW, limit)
  assert.match((d as { refused: string }).refused, /in the last 24 hours\. Try again in 1 hour\./)
  // Starts older than a day, and running entries older than staleMs, no longer count.
  const old = { starts: [{ key: "a", at: NOW - 25 * 60 * MIN }], running: [{ id: "z", key: "a", at: NOW - CREATE_LIMITS["create-run"].staleMs }] }
  const ok = createLimitDecision("create-run", old, "b", "y", NOW)
  assert.ok("record" in ok && ok.record.starts.length === 1 && ok.record.running.length === 1)
})

test("SW-26: Run job counts a row once: the table's resume of the same row is not a new start", () => {
  const limit = { ...CREATE_LIMITS["create-run"], maxRunning: 99 }
  const full = { starts: Array.from({ length: 20 }, (_, i) => ({ key: `row${i}`, at: NOW - 10 * MIN })), running: [] }
  const again = createLimitDecision("create-run", full, "row3", "x", NOW, limit)
  assert.ok("record" in again && again.repeat && again.record.starts.length === 20)
  assert.ok("refused" in createLimitDecision("create-run", full, "row-new", "x", NOW, limit))
})

test("SW-26: a limit that cannot be read refuses (fails closed); a refusal is a 429", async () => {
  const broken: CreateLimitStore = { transact: async () => { throw new Error("firestore down") } }
  assert.deepEqual(await beginCreateRun("generate-copy", "a@example.com", "k", broken), { refused: CREATE_LIMIT_UNREADABLE, status: 503 })
  const store = memoryStore()
  for (let i = 0; i < 2; i++) assert.ok("end" in (await beginCreateRun("create-run", "a@example.com", `row${i}`, store)))
  const third = await beginCreateRun("create-run", "a@example.com", "row9", store)
  assert.equal("refused" in third && third.status, 429)
})

test("SW-26: both routes take the limit before any paid call and end it in a finally", () => {
  for (const [route, call, work] of [
    ["generate-copy", 'beginCreateRun("generate-copy", requestedBy.actorEmail, crypto.randomUUID())', "withProfile(p.active"],
    ["create-run", 'beginCreateRun("create-run", auth.session.email.toLowerCase(), r.id)', "runCreateRow(await createRunDeps()"],
  ] as const) {
    const src = readFileSync(join(ROOT, `app/api/admin/content/${route}/route.ts`), "utf8")
    const at = src.indexOf(call)
    assert.ok(at > 0 && at < src.indexOf(work), `${route}: limited before the work`)
    assert.match(src, /if \("refused" in limit\) return NextResponse\.json\(\{ error: limit\.refused, code: "create-limit" \}, \{ status: limit\.status \}\)/)
    assert.match(src, /\} finally \{\n    await limit\.end\(\)\n  \}\n\}/)
  }
})

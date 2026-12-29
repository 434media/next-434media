/**
 * The outreach sequence cannot send a step twice (2b fix 11).
 *
 * The store below behaves like a Firestore transaction: `update` reads a
 * version, yields (so concurrent callers interleave), and commits only if the
 * version is unchanged — otherwise it re-runs the function, as Firestore does.
 * This proves the claim logic; Firestore's own transaction guarantee is what
 * production relies on underneath it.
 *
 * Run: tsx --test lib/__tests__/outreach-claim.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { OutreachSequencePanel } from "@/components/crm/OutreachSequencePanel"
import { advanceSequence } from "@/lib/outreach-sequence"
import { SendRefused, sendError } from "@/lib/send-refusal"
import type { Lead, OutreachSequence } from "@/types/crm-types"
import {
  CLAIM_STALE_MS,
  decideClaim,
  decideControl,
  decideEnrol,
  type ControlDecision,
  type EnrolDecision,
  idempotencyKey,
  sendStepOnce,
  type ClaimableSequence,
  type SequenceStore,
  type StepSender,
  UNCLEAR_RETRY_MS,
  unansweredStep,
} from "../outreach-claim"
import { nextSendAt } from "../outreach-sequence"
import { stepGapMinutes } from "../outreach-step-gap"

interface Seq extends ClaimableSequence {
  sent: number[]
  /** The step a resume moved past, and when it was tried. */
  past?: number
  at?: string
}

class FakeStore implements SequenceStore<Seq> {
  docs = new Map<string, { seq: Seq; version: number }>()
  conflicts = 0
  put(id: string, seq: Seq) {
    this.docs.set(id, { seq: structuredClone(seq), version: 0 })
  }
  get(id: string) {
    return this.docs.get(id)!.seq
  }
  async update<T>(id: string, fn: (seq: Seq | undefined) => { next?: Seq; result: T }): Promise<T> {
    for (;;) {
      const doc = this.docs.get(id)
      const version = doc?.version ?? -1
      const { next, result } = fn(doc ? structuredClone(doc.seq) : undefined)
      await new Promise((r) => setImmediate(r)) // let concurrent transactions interleave
      const now = this.docs.get(id)
      if ((now?.version ?? -1) !== version) {
        this.conflicts++
        continue // retry, as a Firestore transaction does on contention
      }
      if (next) this.docs.set(id, { seq: structuredClone(next), version: version + 1 })
      return result
    }
  }
}

/** Records every send; can fail on demand, or "crash" after sending. */
class FakeSender implements StepSender {
  calls: string[] = []
  tried: string[] = []
  /** What the next sends meet, in order; then every send is accepted. */
  fail: Error[] = []
  async send(key: string) {
    await new Promise((r) => setImmediate(r))
    this.tried.push(key)
    const err = this.fail.shift()
    if (err) throw err
    this.calls.push(key)
    return { id: `email-${this.calls.length}` }
  }
}

const active = (step = 1): Seq => ({ status: "active", next_step: step, enrolled_at: "2026-10-07T00:00:00.000Z", sent: [] })
const advance = (seq: Seq) => ({
  next: { ...seq, sent: [...seq.sent, seq.next_step!], next_step: seq.next_step! < 3 ? seq.next_step! + 1 : null },
})
const run = (store: FakeStore, sender: FakeSender, leadId: string, step: number, runId: string, now = () => new Date()) =>
  sendStepOnce({ leadId, step, runId, now, store, sender, advance, refused: (err) => err instanceof SendRefused, wait: async (ms) => void waits.push(ms) })
const waits: number[] = []

test("two simultaneous runs on one lead send the step once", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  store.put("L1", active(1))
  const results = await Promise.all([run(store, sender, "L1", 1, "a"), run(store, sender, "L1", 1, "b")])
  assert.equal(sender.calls.length, 1)
  assert.deepEqual(results.map((r) => r.action).sort(), ["sent", "skipped"])
  assert.deepEqual(store.get("L1").sent, [1])
  assert.equal(store.get("L1").next_step, 2)
  assert.equal(store.get("L1").claim, null)
  assert.ok(store.conflicts > 0, "the race must actually have happened")
})

test("enrolment racing the cron sends step 1 once", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  store.put("L1", active(1))
  await Promise.all([run(store, sender, "L1", 1, "enroll"), run(store, sender, "L1", 1, "cron")])
  assert.equal(sender.calls.length, 1)
})

test("overlapping cron runs across three leads send each lead once", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  for (const id of ["A", "B", "C"]) store.put(id, active(2))
  const tick = (runId: string) => Promise.all(["A", "B", "C"].map((id) => run(store, sender, id, 2, runId)))
  await Promise.all([tick("r1"), tick("r2"), tick("r3")])
  assert.equal(sender.calls.length, 3)
  assert.deepEqual([...new Set(sender.calls)].length, 3)
  for (const id of ["A", "B", "C"]) assert.deepEqual(store.get(id).sent, [2])
})

test("a run that dies after sending leaves the step paused for review, never re-sent", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  store.put("L1", active(1))
  // Simulate the crash: claim taken and email sent, settle never ran.
  const t0 = new Date("2026-10-07T15:00:00.000Z")
  await store.update("L1", (seq) => ({ next: { ...seq!, claim: { step: 1, claimed_at: t0.toISOString(), run_id: "dead" } }, result: null }))
  await sender.send(idempotencyKey("L1", active().enrolled_at, 1))
  // Next day's run.
  const r = await run(store, sender, "L1", 1, "next-day", () => new Date(t0.getTime() + 24 * 3600 * 1000))
  assert.equal(r.action, "stale")
  assert.equal(sender.calls.length, 1, "no second send")
  assert.equal(store.get("L1").status, "paused")
  assert.equal(store.get("L1").needs_review?.step, 1)
})

test("a fresh claim held by another run is skipped, not treated as stale", () => {
  const now = new Date("2026-10-07T15:05:00.000Z")
  const seq = { ...active(1), claim: { step: 1, claimed_at: new Date(now.getTime() - CLAIM_STALE_MS + 1000).toISOString(), run_id: "x" } }
  assert.deepEqual(decideClaim(seq, 1, now), { kind: "skip", reason: "claimed" })
})

test("a clear refusal releases the claim; the next run sends once, with the same key", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  store.put("L1", active(1))
  sender.fail = [new SendRefused("rate limited")]
  await assert.rejects(run(store, sender, "L1", 1, "r1"), /rate limited/)
  assert.equal(sender.tried.length, 1, "a refusal is not asked again in the same run")
  assert.equal(store.get("L1").claim, null)
  assert.equal(store.get("L1").next_step, 1)
  const r = await run(store, sender, "L1", 1, "r2")
  assert.equal(r.action, "sent")
  assert.deepEqual(sender.calls, [idempotencyKey("L1", active().enrolled_at, 1)])
})

test("a send with no clear answer is asked again under the same key, once, and an answer settles it", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  store.put("L1", active(1))
  sender.fail = [new Error("no answer")]
  waits.length = 0
  assert.equal((await run(store, sender, "L1", 1, "r1")).action, "sent")
  const key = idempotencyKey("L1", active().enrolled_at, 1)
  assert.deepEqual([sender.tried, sender.calls, waits], [[key, key], [key], [UNCLEAR_RETRY_MS]])
  assert.deepEqual([store.get("L1").next_step, store.get("L1").claim], [2, null])
})

test("with no clear answer twice the step is never sent again on its own: paused for review, whatever the second error says", async () => {
  for (const second of [new Error("no answer"), new SendRefused("rate limited")]) {
    const store = new FakeStore(); const sender = new FakeSender()
    store.put("L1", active(2))
    sender.fail = [new Error("no answer"), second]
    const r = await run(store, sender, "L1", 2, "r1")
    assert.equal(r.action, "stale", second.message)
    assert.deepEqual([store.get("L1").status, store.get("L1").next_step, store.get("L1").needs_review?.step], ["paused", 2, 2])
    const later = await run(store, sender, "L1", 2, "r2", () => new Date(Date.now() + 25 * 3600 * 1000))
    assert.deepEqual([later.action, sender.calls.length, sender.tried.length], ["skipped", 0, 2])
  }
})

test("a step in doubt: a resume needs the answer, and either answer lets the sequence run again", async () => {
  const tried = "2026-10-07T15:00:00.000Z"
  const day2 = new Date("2026-10-08T15:00:00.000Z")
  const flagged: Seq = { ...active(2), sent: [1], status: "paused", claim: { step: 2, claimed_at: tried, run_id: "dead" }, needs_review: { step: 2, claimed_at: tried, flagged_at: tried } }
  // Flagged, or paused by hand over a dead run's claim: the same question.
  for (const [name, seq] of Object.entries({ flagged, byHand: { ...flagged, needs_review: null } })) {
    const store = new FakeStore(); const sender = new FakeSender()
    store.put("L1", seq)
    const asked = await control(store, "L1", "resume", day2)
    assert.ok(!asked.ok && /Email 2 may already have gone out/.test(asked.reason), name)
    assert.equal(store.get("L1").status, "paused", name)
    // It had not gone out: the same step goes, once, and nothing pauses it again.
    assert.equal((await control(store, "L1", "resume", day2, false)).ok, true, name)
    assert.deepEqual([store.get("L1").claim, store.get("L1").needs_review, store.get("L1").next_step], [null, null, 2], name)
    assert.equal((await run(store, sender, "L1", 2, "r2", () => day2)).action, "sent", name)
    assert.equal(sender.calls.length, 1, name)
    // It had: the sequence moves past it, from when it was tried, and only the next step is sent.
    store.put("L2", seq)
    assert.equal((await control(store, "L2", "resume", day2, true)).ok, true, name)
    const past = store.get("L2")
    assert.deepEqual([past.status, past.next_step, past.past, past.at, past.claim, past.needs_review], ["active", 3, 2, tried, null, null], name)
    assert.equal((await run(store, sender, "L2", 2, "r3", () => day2)).action, "skipped", name)
    assert.equal((await run(store, sender, "L2", 3, "r3", () => day2)).action, "sent", name)
  }
  // Nothing in doubt: a claim whose run may still be at work asks nothing, and a flagged step may be stopped at once.
  const now = new Date(Date.parse(tried) + 60_000)
  assert.equal(unansweredStep({ ...flagged, needs_review: null }, now), null)
  assert.equal(decideControl({ ...flagged, needs_review: null }, "resume", now).ok, true)
  assert.equal(decideControl(flagged, "stop", now).ok, true)
  assert.equal(decideControl({ ...flagged, needs_review: null }, "stop", now).ok, false)
})

test("the panel asks about a step in doubt instead of offering Resume, and offers Resume otherwise", () => {
  const tried = "2026-10-07T15:00:00.000Z"
  const steps = [1, 2, 3].map((n) => ({ n, subject: "s", body: "b" }))
  const panel = (seq: object) =>
    renderToStaticMarkup(createElement(OutreachSequencePanel, {
      lead: { id: "L1", email: "lead@example.test", status: "contacted", outreach_sequence: { ...active(2), enrolled_by: "rep@example.test", steps, ...seq } } as unknown as Lead,
      isEditing: true,
      onSequenceAction: async () => ({ ok: true }),
    }))
  const doubt = panel({ status: "paused", needs_review: { step: 2, claimed_at: tried, flagged_at: tried } })
  assert.match(doubt, /Email 2 may already have gone out/)
  assert.match(doubt, /It went out, continue/)
  assert.match(doubt, /It did not, send it again/)
  assert.doesNotMatch(doubt, />\s*Resume/)
  const paused = panel({ status: "paused", next_send_at: "2026-10-13" })
  assert.match(paused, /Resume/)
  assert.match(paused, /Next: email 2 of 3 on Oct 13/, "a day is shown as that day, in any time zone")
  assert.doesNotMatch(paused, /may already have gone out/)
})

test("only a clear refusal counts as not sent", () => {
  for (const statusCode of [400, 401, 403, 422, 429]) assert.ok(sendError({ message: "x", statusCode }) instanceof SendRefused, String(statusCode))
  for (const statusCode of [408, 409, 500, 502, 503, null, undefined]) assert.ok(!(sendError({ message: "x", statusCode }) instanceof SendRefused), String(statusCode))
})

test("moving past a step stamps it and schedules the next, or completes the sequence", () => {
  const seq = { ...active(1), enrolled_by: "rep@example.test", steps: [1, 2, 3].map((n) => ({ n: n as 1 | 2 | 3, subject: "s", body: "b" })) } as unknown as OutreachSequence
  const at = new Date("2026-10-07T15:00:00.000Z")
  const second = advanceSequence(seq, 1, at)
  assert.deepEqual([second.next_step, second.status, second.steps[0].sent_at, "resend_email_id" in second.steps[0]], [2, "active", at.toISOString(), false])
  assert.ok(second.next_send_at! > at.toISOString().slice(0, 10))
  const done = advanceSequence(second, 3, at, "email-3")
  assert.deepEqual([done.next_step, done.status, done.stopped_reason, done.steps[2].resend_email_id], [null, "completed", "completed", "email-3"])
})

test("paused, stopped and already-advanced sequences send nothing", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  store.put("P", { ...active(1), status: "paused" })
  store.put("S", { ...active(1), status: "stopped" })
  store.put("M", active(2))
  const r = await Promise.all([run(store, sender, "P", 1, "x"), run(store, sender, "S", 1, "x"), run(store, sender, "M", 1, "x")])
  assert.deepEqual(r.map((x) => (x.action === "skipped" ? x.reason : x.action)), ["not_active", "not_active", "step_moved"])
  assert.equal(sender.calls.length, 0)
})

test("the idempotency key is stable per lead, enrolment and step", () => {
  assert.equal(idempotencyKey("L1", "e", 2), idempotencyKey("L1", "e", 2))
  assert.notEqual(idempotencyKey("L1", "e", 2), idempotencyKey("L1", "e", 3))
  assert.notEqual(idempotencyKey("L1", "e", 2), idempotencyKey("L1", "f", 2))
  assert.ok(idempotencyKey("x".repeat(300), "e", 1).length <= 256)
})

test("production ignores SEQUENCE_STEP_GAP_MINUTES; preview and local honour it", () => {
  assert.equal(stepGapMinutes({ SEQUENCE_STEP_GAP_MINUTES: "1", VERCEL_ENV: "production" }), 0)
  assert.equal(stepGapMinutes({ SEQUENCE_STEP_GAP_MINUTES: "1", VERCEL_ENV: "preview" }), 1)
  assert.equal(stepGapMinutes({ SEQUENCE_STEP_GAP_MINUTES: "2" }), 2)
  assert.equal(stepGapMinutes({ VERCEL_ENV: "preview" }), 0)
  assert.equal(stepGapMinutes({ SEQUENCE_STEP_GAP_MINUTES: "nope", VERCEL_ENV: "preview" }), 0)
})

// ── Review 2026-12-09, M5: enrolment and the rep's controls, decided inside the transaction ──

/** The route's enrolment, as it runs through the store: decideEnrol on the sequence read inside the transaction. */
const enrol = (store: FakeStore, id: string, enrolledAt: string) =>
  store.update<EnrolDecision>(id, (cur) => {
    const d = decideEnrol(cur)
    return d.ok ? { next: { status: "active", next_step: 1, enrolled_at: enrolledAt, sent: [] } as Seq, result: d } : { result: d }
  })
const control = (store: FakeStore, id: string, action: "pause" | "resume" | "stop", now = new Date(), alreadySent?: boolean) =>
  store.update<ControlDecision<Seq>>(id, (cur) => {
    const past = (seq: Seq, step: number, at: Date): Seq => ({ ...advance(seq).next, at: at.toISOString(), past: step })
    const d = decideControl(cur, action, now, alreadySent === undefined ? undefined : { alreadySent, advance: past })
    return d.ok ? { next: d.next, result: d } : { result: d }
  })

test("M5: enrolling twice is refused, so step 1 is never sent under a second key", async () => {
  const store = new FakeStore(); const sender = new FakeSender()
  store.put("E", { status: "completed", next_step: null, enrolled_at: "2026-01-01T00:00:00.000Z", sent: [1, 2, 3] })
  const [a, b] = await Promise.all([enrol(store, "E", "2026-12-09T10:00:00.000Z"), enrol(store, "E", "2026-12-09T10:00:01.000Z")])
  assert.equal([a, b].filter((r) => r.ok).length, 1, "exactly one of two simultaneous enrolments wins")
  const enrolledAt = store.get("E").enrolled_at
  await run(store, sender, "E", 1, "r1")
  const again = await enrol(store, "E", "2026-12-09T11:00:00.000Z")
  assert.equal(again.ok, false)
  assert.equal(store.get("E").enrolled_at, enrolledAt, "the enrolment (and every key) is unchanged")
  await run(store, sender, "E", 1, "r2")
  assert.deepEqual(sender.calls, [idempotencyKey("E", enrolledAt, 1)])

  assert.equal(decideEnrol(undefined).ok, true)
  assert.equal(decideEnrol({ ...active(2), status: "paused" }).ok, false)
  assert.equal(decideEnrol({ ...active(2), status: "stopped" }).ok, true)
})

test("M5: a stop during a fresh claim is refused and the claim survives to settle", async () => {
  const store = new FakeStore()
  const now = new Date("2026-12-09T12:00:00.000Z")
  store.put("C", { ...active(1), claim: { step: 1, claimed_at: new Date(now.getTime() - 60_000).toISOString(), run_id: "cron" } })
  const r = await control(store, "C", "stop", now)
  assert.equal(r.ok, false)
  assert.equal(store.get("C").status, "active")
  assert.equal(store.get("C").claim?.run_id, "cron", "the claim is not erased")
  // A pause while claimed keeps the claim too, so the run can still settle what it sent.
  const p = await control(store, "C", "pause", now)
  assert.equal(p.ok, true)
  assert.equal(store.get("C").claim?.run_id, "cron")
})

test("M5: a stale claim (a dead run) may be stopped", async () => {
  const store = new FakeStore()
  const now = new Date("2026-12-09T12:00:00.000Z")
  store.put("D", { ...active(2), status: "paused", claim: { step: 2, claimed_at: new Date(now.getTime() - CLAIM_STALE_MS - 1).toISOString(), run_id: "dead" } })
  const r = await control(store, "D", "stop", now)
  assert.equal(r.ok, true)
  assert.equal(store.get("D").status, "stopped")
  assert.equal(store.get("D").next_step, null)
})

test("M5: pause only active, resume only paused, nothing restarts a finished sequence", () => {
  const now = new Date()
  assert.equal(decideControl(active(1), "pause", now).ok, true)
  assert.equal(decideControl(active(1), "resume", now).ok, false)
  assert.equal(decideControl({ ...active(1), status: "paused" }, "resume", now).ok, true)
  assert.equal(decideControl({ ...active(1), status: "paused" }, "pause", now).ok, false)
  for (const status of ["stopped", "completed"]) {
    for (const action of ["pause", "resume", "stop"] as const) assert.equal(decideControl({ ...active(1), status }, action, now).ok, false, `${status} ${action}`)
  }
  assert.equal(decideControl(undefined, "stop", now).ok, false)
})

test("M5: the sequence route writes enrolment and the controls through the transaction, never a stale updateLead", () => {
  const route = readFileSync(join(__dirname, "..", "..", "app/api/admin/leads/[id]/sequence/route.ts"), "utf8")
  assert.match(route, /updateLeadSequenceTx<EnrolDecision>\(id, \(cur\) => \{\s*const d = decideEnrol\(cur\)/)
  assert.match(route, /updateLeadSequenceTx<ControlDecision<OutreachSequence>>\(id, \(cur\) => \{\s*const d = decideControl\(cur, action, now, answer\)/)
  assert.doesNotMatch(route, /updateLead\(/)
  assert.doesNotMatch(route, /\{ \.\.\.seq, status:/)
})

// ---- the day a follow-up falls on is San Antonio's ----
test("the next sequence step is counted from the day it is in San Antonio, not in UTC", () => {
  // Thursday 2026-12-31, 9 AM and 7 PM Central (already Friday in UTC): the same day there, so the same next step.
  for (const iso of ["2026-12-31T15:00:00.000Z", "2027-01-01T01:00:00.000Z"]) {
    assert.equal(nextSendAt(new Date(iso), 1), "2027-01-06", iso)
    assert.equal(nextSendAt(new Date(iso), 2), "2027-01-07", iso)
  }
})

test("no follow-up screen or route reads today in UTC, which is tomorrow from 6 PM in winter", () => {
  for (const file of [
    "app/api/admin/followups/route.ts",
    "app/api/admin/crm/route.ts",
    "app/api/admin/leads/[id]/send-outreach/route.ts",
    "app/api/admin/leads/[id]/sequence/route.ts",
    "components/crm/LeadsView.tsx",
  ]) {
    const src = readFileSync(join(__dirname, "../..", file), "utf8")
    assert.match(src, /centralDay\((new Date\(\)|now)\)/, file)
    assert.doesNotMatch(src, /new Date\(\)\.toISOString\(\)\.(split\("T"\)\[0\]|slice\(0, 10\))/, file)
  }
})

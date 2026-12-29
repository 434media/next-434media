/**
 * Offline. The broadcast engine records as it goes (review 2026-12-09, M6; outbound-compliance §4, "record immediately
 * after, per recipient"): each batch Resend accepts, and each single send, reaches the ledger before anything else is
 * sent, so a throw mid-run never loses who was already mailed. Every hand-off carries an idempotency key.
 *
 * The sender, the ledger, the run log and the CRM record are injected fakes: no Resend, no Firestore.
 * Run: tsx --test lib/__tests__/broadcast-send.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { parseControls } from "../agent/controls"
import { batchKey, sendBroadcast, type BroadcastPayload, type BroadcastSender } from "../broadcast-send"
import { RESEND_DOMAIN } from "../resend"
import { SendRefused } from "../send-refusal"

process.env.UNSUBSCRIBE_SECRET ||= "test-secret-for-broadcast-send"

const running = () => Promise.resolve(parseControls({ stopped: false, skills: {}, sends: {} }))
const people = (n: number) => Array.from({ length: n }, (_, i) => ({ email: `p${i}@example.com`, audiences: ["a"] }))

class FakeSender implements BroadcastSender {
  calls: Array<{ kind: "batch" | "single"; key: string; to: string[] }> = []
  constructor(private readonly rule: (kind: "batch" | "single", n: number, to: string[]) => "ok" | "refuse" | "throw" = () => "ok") {}
  private n = 0
  private async go(kind: "batch" | "single", payloads: BroadcastPayload[], key: string) {
    const to = payloads.map((p) => String(p.to))
    const r = this.rule(kind, ++this.n, to)
    this.calls.push({ kind, key, to })
    if (r === "throw") throw new Error("network down")
    if (r === "refuse") throw new SendRefused("Resend refused")
  }
  batch(chunk: BroadcastPayload[], key: string) { return this.go("batch", chunk, key) }
  single(p: BroadcastPayload, key: string) { return this.go("single", [p], key) }
}

function harness(sender: BroadcastSender, recipients = people(250)) {
  const ledger: string[] = []
  const recordCalls: string[][] = []
  const base = {
    recipients,
    subject: "Invite",
    from: `Test <vip@${RESEND_DOMAIN}>`,
    replyTo: "vip@example.com",
    registrationUrl: "https://example.com/r",
    label: "test-campaign",
    broadcastId: "test-campaign-1",
    controls: running,
    sender,
    record: async (emails: string[]) => {
      recordCalls.push(emails)
      ledger.push(...emails)
    },
    log: async () => {},
    recordCrm: async () => ({ recorded: true }),
    pause: async () => {},
  }
  return { ledger, recordCalls, opts: base }
}

test("M6: batch 2 throws past the fallback → batch 1 is already in the ledger", async () => {
  // Batch 1 is accepted; batch 2 fails, and the per-email fallback then throws out of the loop (the ledger write
  // itself failing stands in for a crash mid-run).
  const sender = new FakeSender((kind, n) => (kind === "batch" && n === 2 ? "refuse" : "ok"))
  const h = harness(sender)
  let crashAfter = 0
  h.opts.record = async (emails: string[]) => {
    if (++crashAfter === 2) throw new Error("crash after the first fallback send")
    h.recordCalls.push(emails)
    h.ledger.push(...emails)
  }
  await assert.rejects(sendBroadcast(h.opts), /crash/)
  assert.deepEqual(h.ledger, people(100).map((p) => p.email), "batch 1 was recorded the moment Resend accepted it")
})

test("M6: every accepted batch and every single send is recorded as it happens, with the run's id", async () => {
  const sender = new FakeSender((kind, n, to) => (kind === "batch" && n === 2 ? "refuse" : kind === "single" && to[0] === "p150@example.com" ? "refuse" : "ok"))
  const h = harness(sender)
  const ids: string[] = []
  const record = h.opts.record
  h.opts.record = async (emails: string[], id?: string) => { ids.push(id!); await record(emails) }
  const r = await sendBroadcast(h.opts)
  assert.equal(r.sent, 249)
  assert.equal(r.failed, 1)
  assert.deepEqual(new Set(h.ledger), new Set(r.sentEmails))
  assert.ok(!h.ledger.includes("p150@example.com"), "a refused single is never recorded")
  // One record for batch 1, one per accepted single of batch 2, one for batch 3.
  assert.equal(h.recordCalls.length, 1 + 99 + 1)
  assert.deepEqual([...new Set(ids)], ["test-campaign-1"])
})

test("M6: every hand-off has an idempotency key; the fallback singles get their own", async () => {
  const sender = new FakeSender((kind, n) => (kind === "batch" && n === 1 ? "refuse" : "ok"))
  const h = harness(sender, people(3))
  await sendBroadcast(h.opts)
  assert.deepEqual(
    sender.calls.map((c) => [c.kind, c.key]),
    [
      ["batch", batchKey("test-campaign", people(3).map((p) => p.email))],
      ["single", "test-campaign-p0@example.com"],
      ["single", "test-campaign-p1@example.com"],
      ["single", "test-campaign-p2@example.com"],
    ],
  )
  for (const c of sender.calls) assert.ok(c.key && c.key.length <= 256)
})

test("M6: a real send without a ledger recorder is refused before anything is sent", async () => {
  const sender = new FakeSender()
  const h = harness(sender, people(2))
  const noRecord = { ...h.opts, record: undefined }
  await assert.rejects(sendBroadcast(noRecord), /record/)
  assert.equal(sender.calls.length, 0)
  // A dry run needs none.
  assert.equal((await sendBroadcast({ ...noRecord, dryRun: true })).attempted, 2)
})

test("M6: Stop all mid-run stops the loop; what was sent before it is recorded", async () => {
  let reads = 0
  const h = harness(new FakeSender())
  h.opts.controls = () => Promise.resolve(parseControls({ stopped: ++reads > 1, skills: {}, sends: {} }))
  const r = await sendBroadcast(h.opts)
  assert.equal(r.stoppedAll, true)
  assert.equal(r.sent, 100)
  assert.equal(h.ledger.length, 100)
})

test("a batch with no clear answer is asked once more under the same key, never address by address", async () => {
  const sender = new FakeSender((_kind, n) => (n === 1 ? "throw" : "ok"))
  const h = harness(sender, people(3))
  const r = await sendBroadcast(h.opts)
  assert.deepEqual(sender.calls.map((c) => c.kind), ["batch", "batch"])
  assert.equal(sender.calls[0].key, sender.calls[1].key)
  assert.deepEqual([r.sent, r.unclear], [3, []])
})

test("with no clear answer twice the run stops, names who is in doubt, and the ledger keeps a re-run off them", async () => {
  const everyone = people(250)
  for (const again of ["throw", "refuse"] as const) {
    const sender = new FakeSender((_kind, n) => (n === 2 ? "throw" : n === 3 ? again : "ok"))
    const h = harness(sender, everyone)
    const ids: string[] = []
    const record = h.opts.record
    h.opts.record = async (emails: string[], id?: string) => { ids.push(id!); await record(emails) }
    const r = await sendBroadcast(h.opts)
    const doubted = everyone.slice(100, 200).map((p) => p.email)
    assert.deepEqual([r.sent, r.failed, r.unclear, sender.calls.length], [100, 0, doubted, 3], again)
    assert.ok(!r.sentEmails.some((e) => doubted.includes(e)), "someone in doubt is not reported as sent")
    assert.deepEqual(ids, ["test-campaign-1", "test-campaign-1:unclear"])
    // The re-run, as scripts/send-broadcast.ts builds it: only the people no one has tried.
    const rerun = new FakeSender()
    await sendBroadcast({ ...h.opts, sender: rerun, recipients: everyone.filter((p) => !h.ledger.includes(p.email)) })
    assert.deepEqual(rerun.calls.flatMap((c) => c.to), everyone.slice(200).map((p) => p.email))
  }
})

test("one address with no clear answer stops the run there; a refusal of one address does not", async () => {
  const sender = new FakeSender((kind, _n, to) => (kind === "batch" ? "refuse" : to[0] === "p0@example.com" ? "refuse" : to[0] === "p2@example.com" ? "throw" : "ok"))
  const h = harness(sender, people(5))
  const r = await sendBroadcast(h.opts)
  assert.deepEqual([r.sentEmails, r.errors.map((e) => e.email), r.unclear], [["p1@example.com"], ["p0@example.com"], ["p2@example.com"]])
  assert.ok(!sender.calls.some((c) => c.to[0] === "p3@example.com"))
  // Nor does the next batch go.
  const more = new FakeSender((kind, _n, to) => (kind === "batch" ? "refuse" : to[0] === "p2@example.com" ? "throw" : "ok"))
  const r2 = await sendBroadcast(harness(more, people(150)).opts)
  assert.deepEqual([r2.batches, r2.unclear], [1, ["p2@example.com"]])
})

test("Stop all pressed after an unclear answer stops the second try too", async () => {
  let reads = 0
  const sender = new FakeSender(() => "throw")
  const h = harness(sender, people(3))
  h.opts.controls = () => Promise.resolve(parseControls({ stopped: ++reads > 1, skills: {}, sends: {} }))
  const r = await sendBroadcast(h.opts)
  assert.deepEqual([sender.calls.length, r.sent, r.unclear.length], [1, 0, 3])
})

test("a batch's key is its people's: the same on a re-run in any order, another for anyone else", () => {
  const [a, b, c] = ["a@example.com", "b@example.com", "c@example.com"]
  assert.equal(batchKey("x", [a, b]), batchKey("x", [" B@example.com", a]))
  assert.notEqual(batchKey("x", [a, b]), batchKey("x", [a, c]))
  assert.notEqual(batchKey("x", [a, b]), batchKey("y", [a, b]))
})

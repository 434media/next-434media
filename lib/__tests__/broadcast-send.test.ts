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
import { sendBroadcast, type BroadcastPayload, type BroadcastSender } from "../broadcast-send"
import { RESEND_DOMAIN } from "../resend"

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
    if (r === "refuse") throw new Error("Resend refused")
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
  const sender = new FakeSender((kind, n) => (kind === "batch" && n === 1 ? "throw" : "ok"))
  const h = harness(sender, people(3))
  await sendBroadcast(h.opts)
  assert.deepEqual(
    sender.calls.map((c) => [c.kind, c.key]),
    [
      ["batch", "test-campaign-b0"],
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

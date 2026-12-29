/**
 * Offline. The sending gates from the 2026-12-09 independent review, High findings H4, H5, H8 and H9:
 *
 * - H4: a promotion from a partner list stays cold; only a full admin may override a source (lib/promote-source.ts).
 * - H5: Stop all is read immediately before every send in the 1:1 outreach, the sequence engine (enrolment and the
 *   weekday cron) and broadcasts (lib/outbound-gates.ts assertSendsRunning).
 * - H8: an unattended sequence step holds when its consent read fails (lib/outbound-gates.ts consentDecision).
 * - H9: Resend complaints and permanent bounces add a suppression (lib/resend-suppression.ts).
 * - M1: the 1:1 outreach fails closed on an unreadable consent read, and its opt-out override never passes a hard
 *   bounce or a complaint (lib/outbound-gates.ts outreachConsentDecision).
 *
 * And TSK-143: server-side GA4 events are sent from Production only (lib/ga4-measurement-protocol.ts).
 *
 * Each source check reads the code as committed, so a path that drops its gate fails here.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { STOPPED, parseControls, readAgentControls } from "../agent/controls"
import { HARD_SUPPRESSIONS, SendsStoppedError, assertSendsRunning, consentDecision, isSendsStopped, outreachConsentDecision } from "../outbound-gates"
import { resendEventSuppressions } from "../resend-suppression"
import { LEAD_SOURCES, promoteSourceOptions, resolvePromoteSource } from "../promote-source"
import { coldOutreachGateForLead } from "../prospecting/scorer"
import { sendMeasurementProtocolEvents } from "../ga4-measurement-protocol"
import type { Lead } from "../../types/crm-types"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")
const running = () => Promise.resolve(parseControls({ stopped: false, skills: {}, sends: {} }))
const stopped = () => Promise.resolve(parseControls({ stopped: true, skills: {}, sends: {} }))

// ── H4 ──

test("H4: a partner list can never be promoted warm, and only a full admin overrides a source", () => {
  assert.deepEqual(resolvePromoteSource("partner_list_members", undefined, false), { source: "partner" })
  for (const warm of ["web", "event", "newsletter", "referral", "social", "manual"]) {
    const d = resolvePromoteSource("partner_list_members", warm, true)
    assert.ok("error" in d && d.status === 400, `partner → ${warm} must be refused`)
  }
  assert.deepEqual(resolvePromoteSource("partner_list_members", "prospected", true), { source: "prospected" })
  const intern = resolvePromoteSource("partner_list_members", "prospected", false)
  assert.ok("error" in intern && intern.status === 403)
  const warmIntern = resolvePromoteSource("contact_forms", "event", false)
  assert.ok("error" in warmIntern && warmIntern.status === 403)
  const junk = resolvePromoteSource("contact_forms", "cold-call", true)
  assert.ok("error" in junk && junk.status === 400)
  assert.deepEqual(resolvePromoteSource("contact_forms", "event", true), { source: "event" })
  assert.deepEqual([...promoteSourceOptions("partner_list_members")].sort(), ["partner", "prospected"])
  assert.equal(promoteSourceOptions("contact_forms").length, LEAD_SOURCES.length)
})

test("H4: every source a partner promotion can carry is cold to the US-only gate", () => {
  for (const override of [undefined, ...LEAD_SOURCES]) {
    const d = resolvePromoteSource("partner_list_members", override, true)
    if ("error" in d) continue
    const lead = { id: "x", source: d.source, country: "MX", location: "Monterrey" } as unknown as Lead
    assert.equal(coldOutreachGateForLead(lead).allowed, false, `a non-US partner contact promoted as ${d.source} passed the cold gate`)
  }
})

test("H4: the promote route decides the source through resolvePromoteSource", () => {
  const route = src("app/api/admin/leads/promote-from-audience/route.ts")
  assert.match(route, /resolvePromoteSource\(collection,\s*body\.overrideSource,\s*await hasFullAdmin\(/)
  assert.doesNotMatch(route, /body\.overrideSource as LeadSource/)
})

// ── H5 ──

test("H5: assertSendsRunning refuses while stopped, and an unreadable switch is stopped", async () => {
  await assertSendsRunning(running)
  await assert.rejects(assertSendsRunning(stopped), (e) => isSendsStopped(e) && e instanceof SendsStoppedError)
  const unreadable = () => readAgentControls(async () => { throw new Error("firestore down") }, { VERCEL_ENV: "production" })
  await assert.rejects(assertSendsRunning(unreadable), isSendsStopped)
  const preview = () => readAgentControls(async () => ({ stopped: false }), { VERCEL_ENV: "preview" })
  await assert.rejects(assertSendsRunning(preview), isSendsStopped)
  assert.equal(STOPPED.stopped, true)
})

/** The first index of `needle` after `from`, or -1. */
const after = (s: string, needle: RegExp, from = 0) => {
  const i = s.slice(from).search(needle)
  return i < 0 ? -1 : from + i
}

test("H5: every outbound path reads Stop all immediately before it sends", () => {
  const outreach = src("app/api/admin/leads/[id]/send-outreach/route.ts")
  const send = after(outreach, /getResend\(\)\.emails\.send\(/)
  const gate = outreach.lastIndexOf("assertSendsRunning(", send)
  assert.ok(send > 0 && gate > 0, "send-outreach: no Stop all read before the send")
  assert.doesNotMatch(outreach.slice(gate, send).replace(/await\s*$/, ""), /await /, "send-outreach: work between the read and the send")

  const seq = src("lib/outreach-sequence.ts")
  const seqSend = after(seq, /getResend\(\)\.emails\.send\(/)
  const seqGate = seq.lastIndexOf("await assertSendsRunning()", seqSend)
  assert.ok(seqSend > 0 && seqGate > 0 && seqSend - seqGate < 200, "outreach-sequence: Stop all is not read immediately before the send")

  const cron = src("app/api/cron/outreach-sequence/route.ts")
  assert.ok(after(cron, /assertSendsRunning\(/) > 0 && after(cron, /assertSendsRunning\(/) < after(cron, /runSequenceStep\(lead\)/), "cron: no Stop all read before the run")

  const enrol = src("app/api/admin/leads/[id]/sequence/route.ts")
  const enrolAt = after(enrol, /action === "enroll"/)
  assert.ok(after(enrol, /assertSendsRunning\(/, enrolAt) > 0 && after(enrol, /assertSendsRunning\(/, enrolAt) < after(enrol, /runSequenceStep\(/, enrolAt), "enrolment: no Stop all read before step 1")

  // The broadcast hands mail to an injectable sender (review 2026-12-09, M6); the gate is read before each hand-off.
  const broadcast = src("lib/broadcast-send.ts")
  for (const call of [/await sender\.batch\(/, /await sender\.single\(/]) {
    const at = after(broadcast, call)
    const prev = broadcast.lastIndexOf("await running()", at)
    assert.ok(at > 0 && prev > 0 && at - prev < 400, `broadcast: no Stop all read before ${call}`)
  }
})

// ── H8 ──

test("H8: a consent read that fails holds the step; it never sends", async () => {
  const ok = { isSuppressed: async () => false, mailchimp: async () => ({ statuses: ["subscribed"] }) }
  assert.deepEqual(await consentDecision("a@example.com", ok), { kind: "send" })
  assert.equal((await consentDecision("a@example.com", { ...ok, isSuppressed: async () => { throw new Error("firestore down") } })).kind, "hold")
  assert.equal((await consentDecision("a@example.com", { ...ok, mailchimp: async () => { throw new Error("mailchimp down") } })).kind, "hold")
  assert.equal((await consentDecision("a@example.com", { ...ok, mailchimp: async () => ({ statuses: [], lookupFailed: true }) })).kind, "hold")
  assert.deepEqual(await consentDecision("a@example.com", { ...ok, isSuppressed: async () => true }), { kind: "stop", reason: "opted_out" })
  assert.deepEqual(await consentDecision("a@example.com", { ...ok, mailchimp: async () => ({ statuses: ["unsubscribed"], lookupFailed: true }) }), { kind: "stop", reason: "opted_out" })
  assert.deepEqual(await consentDecision("a@example.com", { ...ok, mailchimp: async () => ({ statuses: ["cleaned"] }) }), { kind: "stop", reason: "opted_out" })
})

test("H8: the sequence step decides consent with consentDecision, not a lookup that swallows failures", () => {
  const seq = src("lib/outreach-sequence.ts")
  assert.match(seq, /consentDecision\(lead\.email,/)
  assert.match(seq, /consent\.kind === "hold"/)
  assert.doesNotMatch(seq, /getMailchimpMemberProfile\([^)]*\)\.catch\(/)
  assert.match(src("lib/mailchimp-analytics.ts"), /lookupFailed = true/)
})

// ── H9 ──

test("H9: complaints and permanent bounces suppress; a transient bounce does not", () => {
  assert.deepEqual(resendEventSuppressions({ type: "email.complained", data: { to: ["Ana <ANA@Example.com>"] } }), { emails: ["ana@example.com"], reason: "resend-complaint" })
  assert.deepEqual(resendEventSuppressions({ type: "email.bounced", data: { to: ["b@example.com"], bounce: { type: "Permanent" } } }), { emails: ["b@example.com"], reason: "resend-bounce" })
  assert.deepEqual(resendEventSuppressions({ type: "email.bounced", data: { to: "c@example.com" } }), { emails: ["c@example.com"], reason: "resend-bounce" })
  assert.equal(resendEventSuppressions({ type: "email.bounced", data: { to: ["d@example.com"], bounce: { type: "Transient" } } }), null)
  assert.equal(resendEventSuppressions({ type: "email.opened", data: { to: ["e@example.com"] } }), null)
  assert.equal(resendEventSuppressions({ type: "email.complained", data: { to: ["not an address"] } }), null)
})

test("H9: the Resend webhook writes the suppression for bounces and complaints", () => {
  const hook = src("app/api/webhooks/resend/route.ts")
  const at = after(hook, /case "email\.complained"/)
  assert.ok(at > 0, "webhook: no complaint case")
  const body = hook.slice(at, after(hook, /return NextResponse/, at))
  assert.match(body, /resendEventSuppressions\(event\)/)
  assert.match(body, /addSuppressions\(/)
})

// ── M1 ──

const reasons = (reason: string | null, statuses: string[] = ["subscribed"], lookupFailed = false) => ({
  suppressionReason: async () => reason,
  mailchimp: async () => ({ statuses, lookupFailed }),
})

test("M1: an override never passes a cleaned, bounce or complaint suppression", async () => {
  assert.deepEqual([...HARD_SUPPRESSIONS].sort(), ["mailchimp-cleaned", "resend-bounce", "resend-complaint"])
  for (const reason of ["mailchimp-cleaned", "resend-bounce", "resend-complaint"]) {
    for (const override of [false, true]) {
      const d = await outreachConsentDecision("a@example.com", reasons(reason), override)
      assert.equal(d.kind, "refuse", `${reason} override=${override}`)
      assert.ok(d.kind === "refuse" && d.code === "hard_bounce" && !d.canOverride, reason)
    }
  }
  const cleaned = await outreachConsentDecision("a@example.com", reasons(null, ["cleaned"]), true)
  assert.ok(cleaned.kind === "refuse" && cleaned.code === "hard_bounce" && !cleaned.canOverride)
})

test("M1: a consent read that throws, or an unread audience, refuses with no override", async () => {
  const throwsSuppression = { ...reasons(null), suppressionReason: async () => { throw new Error("firestore down") } }
  const throwsMailchimp = { ...reasons(null), mailchimp: async () => { throw new Error("mailchimp down") } }
  for (const r of [throwsSuppression, throwsMailchimp, reasons(null, [], true), reasons("unsubscribe-link", ["subscribed"], true)]) {
    const d = await outreachConsentDecision("a@example.com", r, true)
    assert.ok(d.kind === "refuse" && d.code === "consent_unreadable" && !d.canOverride, JSON.stringify(d))
  }
})

test("M1: a marketing opt-out is refused unless overridden; a clean address sends", async () => {
  for (const r of [reasons("unsubscribe-link"), reasons("mailchimp-unsubscribe"), reasons("unknown"), reasons(null, ["unsubscribed"])]) {
    const refused = await outreachConsentDecision("a@example.com", r, false)
    assert.ok(refused.kind === "refuse" && refused.code === "opted_out" && refused.canOverride)
    assert.deepEqual(await outreachConsentDecision("a@example.com", r, true), { kind: "send", overridden: true })
  }
  assert.deepEqual(await outreachConsentDecision("a@example.com", reasons(null), false), { kind: "send", overridden: false })
})

test("M1: send-outreach decides consent with outreachConsentDecision and keeps no fail-open catch", () => {
  const route = src("app/api/admin/leads/[id]/send-outreach/route.ts")
  assert.match(route, /outreachConsentDecision\(lead\.email,/)
  assert.doesNotMatch(route, /getMailchimpMemberProfile\([^)]*\)\.catch\(/)
  assert.doesNotMatch(route, /consent lookup failed for/)
  assert.match(route, /lookupFailed: mc\.lookupFailed/)
  assert.match(src("lib/firestore-suppression.ts"), /export async function suppressionReason\(/)
})

// ── TSK-143 ──

/** Sends one invented event with made-up credentials and a fake fetch, in the environment given; nothing reaches Google. */
async function sendGa4(env: { VERCEL_ENV?: string; GA4_MP_DEBUG?: string }, keepAlive?: (sent: Promise<unknown>) => void) {
  const settings: Record<string, string | undefined> = {
    VERCEL_ENV: undefined,
    GA4_MP_DEBUG: undefined,
    GA4_MEASUREMENT_ID_MAIN: "G-INVENTED",
    GA4_MEASUREMENT_PROTOCOL_SECRET_MAIN: "made-up-secret",
    ...env,
  }
  const before = Object.fromEntries(Object.keys(settings).map((k) => [k, process.env[k]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  const realFetch = globalThis.fetch
  const realInfo = console.info
  const requests: { method?: string; endpoint: string }[] = []
  const logged: string[] = []
  apply(settings)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    requests.push({ method: init?.method, endpoint: url.origin + url.pathname })
    return url.pathname.startsWith("/debug/") ? new Response("{}", { status: 200 }) : new Response(null, { status: 204 })
  }) as typeof fetch
  console.info = (...args: unknown[]) => void logged.push(args.join(" "))
  try {
    const result = await sendMeasurementProtocolEvents({ client_id: "invented", events: [{ name: "lead_capture" }] }, keepAlive ? { keepAlive } : {})
    return { result, requests, logged }
  } finally {
    globalThis.fetch = realFetch
    console.info = realInfo
    apply(before)
  }
}

for (const [where, VERCEL_ENV] of [["preview", "preview"], ["development", "development"], ["an unset VERCEL_ENV", undefined]] as const) {
  test(`TSK-143: ${where} sends no GA4 event, and logs one line saying so`, async () => {
    const { result, requests, logged } = await sendGa4({ VERCEL_ENV })
    assert.deepEqual(requests, [])
    assert.deepEqual(result, { ok: false, reason: "Not Production" })
    assert.equal(logged.length, 1)
    assert.match(logged[0], /not sent.*not Production/)
    assert.doesNotMatch(logged[0], /G-INVENTED|made-up-secret/)
  })
}

test("TSK-143: Production sends exactly one GA4 request, to the real endpoint", async () => {
  const { result, requests, logged } = await sendGa4({ VERCEL_ENV: "production" })
  assert.deepEqual(requests, [{ method: "POST", endpoint: "https://www.google-analytics.com/mp/collect" }])
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(logged, [])
})

test("TSK-143: GA4_MP_DEBUG=1 off Production reaches Google's validation endpoint only", async () => {
  const { result, requests } = await sendGa4({ VERCEL_ENV: "preview", GA4_MP_DEBUG: "1" })
  assert.deepEqual(requests, [{ method: "POST", endpoint: "https://www.google-analytics.com/debug/mp/collect" }])
  assert.deepEqual(result, { ok: true })
})

test("TSK-143: the server is kept running until a GA4 event has gone out, though no caller waits for it", async () => {
  const kept: Promise<unknown>[] = []
  await sendGa4({ VERCEL_ENV: "production" }, (sent) => void kept.push(sent))
  assert.equal(kept.length, 1)
  assert.deepEqual(await kept[0], { ok: true })
  assert.match(src("lib/ga4-measurement-protocol.ts"), /import \{ after \} from "next\/server"[\s\S]*keepAlive = after\b/)
  const held: Promise<unknown>[] = []
  await sendGa4({ VERCEL_ENV: "preview" }, (sent) => void held.push(sent))
  assert.equal(held.length, 0)
})

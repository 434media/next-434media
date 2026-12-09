/**
 * The Mailchimp webhook's decision (lib/mailchimp-webhook.ts): which events add a suppression, which are ignored, and
 * that nothing clears one or subscribes anyone. Pure; no request, no Firestore.
 * Run: tsx --test lib/__tests__/mailchimp-webhook.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  WEBHOOK_SUPPRESSION_REASONS,
  confirmedWelcomeBrands,
  mailchimpWebhookAction,
  pendingWelcomeId,
  webhookEmail,
  welcomeOnConfirmEmail,
  welcomesOnConfirm,
} from "../mailchimp-webhook"
import { claimThenSendWelcome, type WelcomeClaimDeps } from "../welcome-claim"

const AUD = "aud123"
const ev = (type: string, data: Record<string, string>) => ({
  type,
  ...Object.fromEntries(Object.entries(data).map(([k, v]) => [`data[${k}]`, v])),
})

test("unsubscribe suppresses the address, lowercased", () => {
  assert.deepEqual(mailchimpWebhookAction(ev("unsubscribe", { email: " Person@Example.com ", list_id: AUD, reason: "manual" }), AUD), {
    kind: "suppress",
    email: "person@example.com",
    reason: "mailchimp-unsubscribe",
  })
})

test("cleaned (hard bounce or abuse) suppresses the address", () => {
  for (const reason of ["hard", "abuse"]) {
    assert.deepEqual(mailchimpWebhookAction(ev("cleaned", { email: "b@example.com", list_id: AUD, reason }), AUD), {
      kind: "suppress",
      email: "b@example.com",
      reason: "mailchimp-cleaned",
    })
  }
})

test("upemail suppresses the old address, not the new one", () => {
  assert.deepEqual(mailchimpWebhookAction(ev("upemail", { old_email: "old@example.com", new_email: "new@example.com", list_id: AUD }), AUD), {
    kind: "suppress",
    email: "old@example.com",
    reason: "mailchimp-email-changed",
  })
})

test("profile is not an opt-out: ignored", () => {
  const a = mailchimpWebhookAction(ev("profile", { email: "p@example.com", list_id: AUD }), AUD)
  assert.equal(a.kind, "ignore")
})

test("subscribe goes to the existing lead capture and never suppresses", () => {
  assert.deepEqual(mailchimpWebhookAction(ev("subscribe", { email: "s@example.com", list_id: AUD }), AUD), { kind: "subscribe" })
})

test("campaign, unknown and missing types are ignored", () => {
  for (const t of ["campaign", "resubscribe", ""]) assert.equal(mailchimpWebhookAction(ev(t, { email: "x@example.com", list_id: AUD }), AUD).kind, "ignore")
})

test("another audience, or no audience configured, is ignored", () => {
  assert.equal(mailchimpWebhookAction(ev("unsubscribe", { email: "x@example.com", list_id: "other" }), AUD).kind, "ignore")
  assert.equal(mailchimpWebhookAction(ev("unsubscribe", { email: "x@example.com" }), AUD).kind, "ignore")
  assert.equal(mailchimpWebhookAction(ev("unsubscribe", { email: "x@example.com", list_id: AUD }), undefined).kind, "ignore")
})

test("a missing or malformed address is ignored", () => {
  assert.equal(mailchimpWebhookAction(ev("unsubscribe", { list_id: AUD }), AUD).kind, "ignore")
  assert.equal(mailchimpWebhookAction(ev("cleaned", { email: "not-an-address", list_id: AUD }), AUD).kind, "ignore")
  assert.equal(webhookEmail("a b@example.com"), undefined)
  for (const bad of ["@example.com", "a@b@example.com", "a@example", "a@.com", "a@example.", "x".repeat(250) + "@example.com"]) {
    assert.equal(webhookEmail(bad), undefined, bad)
  }
  assert.equal(webhookEmail(" A.B+tag@Sub.Example.com "), "a.b+tag@sub.example.com")
})

test("a long crafted value is rejected quickly (CodeQL js/polynomial-redos)", () => {
  const t = Date.now()
  assert.equal(webhookEmail("!@!." + "!.".repeat(50_000)), undefined)
  assert.ok(Date.now() - t < 200)
})

test("only suppression reasons exist: the module has no clear or subscribe path", () => {
  assert.deepEqual(Object.values(WEBHOOK_SUPPRESSION_REASONS).sort(), ["mailchimp-cleaned", "mailchimp-email-changed", "mailchimp-unsubscribe"])
  const route = readFileSync("app/api/webhooks/mailchimp/route.ts", "utf8")
  assert.match(route, /secretMatches\(provided, expected\)/)
  assert.doesNotMatch(route, /clearMailchimpRemoved|\.delete\(|status:\s*"subscribed"/)
})

// SP-7: the brand-site welcome goes out only once a double opt-in sign-up is confirmed.

test("a subscribe event in the audience names the address to look up; nothing else does", () => {
  assert.equal(welcomeOnConfirmEmail(ev("subscribe", { email: " Fan@Example.com ", list_id: AUD }), AUD), "fan@example.com")
  assert.equal(welcomeOnConfirmEmail(ev("subscribe", { email: "fan@example.com", list_id: "other" }), AUD), undefined)
  assert.equal(welcomeOnConfirmEmail(ev("subscribe", { email: "fan@example.com", list_id: AUD }), undefined), undefined)
  assert.equal(welcomeOnConfirmEmail(ev("subscribe", { email: "not-an-address", list_id: AUD }), AUD), undefined)
  for (const t of ["unsubscribe", "cleaned", "profile", "upemail", "campaign"]) {
    assert.equal(welcomeOnConfirmEmail(ev(t, { email: "fan@example.com", list_id: AUD }), AUD), undefined, t)
  }
})

test("a confirmed brand-site sign-up gets its brand's welcome", () => {
  const tags = (...names: string[]) => names.map((name, id) => ({ id, name }))
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags: tags("web-ampdproject", "newsletter-signup") }), ["ampd"])
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags: tags("newsletter-signup", "web-salutetotroops") }), ["salutetotroops"])
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags: tags("web-ampdproject", "web-salutetotroops") }), ["ampd", "salutetotroops"])
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags: tags("web-txmxboxing", "newsletter-signup") }), ["txmx"])
})

test("no welcome while pending, or for any status but subscribed", () => {
  const tags = [{ id: 1, name: "web-ampdproject" }]
  for (const status of ["pending", "unsubscribed", "cleaned", "archived", "transactional", undefined]) {
    assert.deepEqual(confirmedWelcomeBrands({ status, tags }), [], String(status))
  }
  assert.deepEqual(confirmedWelcomeBrands(null), [])
})

test("no welcome without a brand site's sign-up tag: canonical brand tags come from the CRM push, not a sign-up", () => {
  const tags = (...names: string[]) => names.map((name, id) => ({ id, name }))
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags: tags("brand:ampd", "brand:salute", "newsletter-signup") }), [])
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags: tags("brand:txmx", "constructor", "__proto__") }), [])
  assert.deepEqual(confirmedWelcomeBrands({ status: "subscribed", tags: "web-ampdproject" }), [])
})

test("the route sends the confirmation welcome only through the member re-read, after the response", () => {
  const route = readFileSync("app/api/webhooks/mailchimp/route.ts", "utf8")
  assert.match(route, /after\(\(\) => welcomeOnConfirm\(confirmed, audienceId\)\)/)
  assert.doesNotMatch(route, /sendWelcomeEmail/)
  const io = readFileSync("lib/mailchimp-welcome-on-confirm.ts", "utf8")
  assert.match(io, /welcomesOnConfirm\(member, pending\)/)
  assert.doesNotMatch(io, /method:\s*"(POST|PUT|PATCH|DELETE)"/)
})

// ── Review 2026-12-09, M2: sign-ups start pending, the welcome waits for the confirmation, one claimed welcome ──

const SIGNUP_ROUTES = ["newsletter", "sdoh-newsletter", "thefeed-newsletter", "txmx-newsletter", "sdoh-impact-report"]

test("M2: every public sign-up route writes pending, and none welcomes at sign-up", () => {
  const lib = readFileSync("lib/newsletter-subscribe.ts", "utf8")
  assert.match(lib, /const status = opts\.status \?\? "pending"/, "subscribeEmail defaults to pending")
  for (const route of SIGNUP_ROUTES) {
    const src = readFileSync(`app/api/${route}/route.ts`, "utf8")
    const call = src.slice(src.indexOf("subscribeEmail({"), src.indexOf("})", src.indexOf("subscribeEmail({")))
    assert.ok(call.length > 0, `${route}: no subscribeEmail call`)
    const status = call.match(/status:\s*([^,\n]+)/)?.[1] ?? ""
    // No status means the pending default; the report form's other branch is a report download without consent.
    assert.ok(!status || /^subscribeToNewsletter \? "pending" : "transactional"$/.test(status.trim()), `${route}: status ${status}`)
    assert.doesNotMatch(call, /"subscribed"/, `${route}: single opt-in`)
    assert.doesNotMatch(src, /sendWelcomeEmail/, `${route}: welcomes before the confirmation`)
    assert.match(src, /queueWelcomeOnConfirm\(\{ email, brand: "/, `${route}: leaves no pending welcome`)
  }
})

test("M2: the public welcome sends only the TXMX fan account; pending-start brands answer 200 and send nothing", () => {
  const src = readFileSync("app/api/public/welcome/route.ts", "utf8")
  assert.match(src, /const SENT_HERE: readonly WelcomeBrand\[\] = \["txmxfan"\]/)
  const gate = src.indexOf("if (!SENT_HERE.includes(brand)) return NextResponse.json({ ok: true })")
  assert.ok(gate > 0 && gate < src.indexOf("sendWelcomeEmail({"), "the pending-start brands return before the send")
})

test("M2: a confirmed member gets its pending 434media.com welcomes; a pending one gets nothing", () => {
  const pending = [{ brand: "sdoh" }, { brand: "txmx", signupSite: "https://www.434media.com/shop" }, { brand: "nope" }]
  assert.deepEqual(welcomesOnConfirm({ status: "pending", tags: [] }, pending), [])
  assert.deepEqual(welcomesOnConfirm(null, pending), [])
  assert.deepEqual(welcomesOnConfirm({ status: "subscribed", tags: [{ id: 1, name: "web-ampdproject" }] }, pending), [
    { brand: "ampd", fromPending: false },
    { brand: "sdoh", fromPending: true },
    { brand: "txmx", signupSite: "https://www.434media.com/shop", fromPending: true },
  ])
  // A brand from both a site tag and a pending row is welcomed once.
  assert.equal(welcomesOnConfirm({ status: "subscribed", tags: [{ id: 1, name: "web-txmxboxing" }] }, [{ brand: "txmx" }]).length, 1)
  assert.equal(pendingWelcomeId("434media", " Fan@Example.com "), "434media__fan@example.com")
})

/** An in-memory ledger with create-if-absent, as the Firestore transaction behaves. */
function ledgerDeps(sendResult: () => Promise<{ id?: string; error?: unknown }>, suppressed = false) {
  const rows = new Map<string, string>()
  let sends = 0
  const deps: WelcomeClaimDeps = {
    isSuppressed: async () => suppressed,
    claim: async (c, e) => {
      await new Promise((r) => setImmediate(r))
      const k = `${c}__${e}`
      if (rows.has(k)) return false
      rows.set(k, "claimed")
      return true
    },
    release: async (c, e) => { rows.delete(`${c}__${e}`) },
    recordSent: async (c, e, id) => { rows.set(`${c}__${e}`, id) },
    send: async () => { sends++; await new Promise((r) => setImmediate(r)); return sendResult() },
  }
  return { deps, rows, sends: () => sends }
}

test("M2: two welcomes at once for one address send once", async () => {
  const l = ledgerDeps(async () => ({ id: "msg_1" }))
  const out = await Promise.all([1, 2, 3].map(() => claimThenSendWelcome("welcome:sdoh", "fan@example.com", l.deps)))
  assert.deepEqual(out.sort(), ["already_sent", "already_sent", "sent"])
  assert.equal(l.sends(), 1)
  assert.equal(l.rows.get("welcome:sdoh__fan@example.com"), "msg_1")
})

test("M2: a refused or thrown send gives the claim back; a suppressed address is never claimed", async () => {
  const refused = ledgerDeps(async () => ({ error: { name: "validation_error" } }))
  assert.equal(await claimThenSendWelcome("welcome:sdoh", "fan@example.com", refused.deps), "failed")
  assert.equal(refused.rows.size, 0)
  const thrown = ledgerDeps(async () => { throw new Error("network") })
  await assert.rejects(claimThenSendWelcome("welcome:sdoh", "fan@example.com", thrown.deps), /network/)
  assert.equal(thrown.rows.size, 0)
  const suppressed = ledgerDeps(async () => ({ id: "x" }), true)
  assert.equal(await claimThenSendWelcome("welcome:sdoh", "fan@example.com", suppressed.deps), "suppressed")
  assert.equal(suppressed.sends(), 0)
  assert.equal(suppressed.rows.size, 0)
})

test("M2: the welcome sender claims the ledger row in a transaction before the send", () => {
  const w = readFileSync("lib/welcome-email.ts", "utf8")
  assert.match(w, /claimThenSendWelcome\(campaign, email, \{/)
  assert.match(w, /claim: claimSent/)
  assert.doesNotMatch(w, /hasSent\(/)
  const ledger = readFileSync("lib/broadcast-ledger.ts", "utf8")
  const claim = ledger.slice(ledger.indexOf("export async function claimSent"))
  assert.match(claim, /runTransaction\(async \(tx\) => \{\s*const snap = await tx\.get\(ref\)\s*if \(snap\.exists\) return false\s*tx\.create\(ref,/)
})

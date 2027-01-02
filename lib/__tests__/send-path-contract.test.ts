/**
 * Offline. CHK-15, the send-path contract (review 2026-12-09; TSK-75). Every place the code hands an email to Resend
 * is classified here, and each class has rules the code must keep. Source-reading, like admin-route-roles.test.ts.
 *
 * 1. Every file under app/, lib/ and scripts/ that calls `.emails.send(` or `.batch.send(` is listed in SENDERS or
 *    EXCEPTIONS. A new send site fails until someone classifies it here, in a pull request the founder reviews (lane 2).
 *    An entry whose file no longer sends fails too, so the list stays exact.
 * 2. Cold, marketing and external senders (mail to people outside 434) read Stop all (`assertSendsRunning(`) before
 *    every hand-off to the provider.
 * 3. Cold and marketing senders decide consent through the shared gate and fail closed: no `.catch(() =>` on a
 *    suppression or Mailchimp read, and no consent catch that only logs and lets the send go on. A marketing sender
 *    records each recipient inside its send loop, right after each hand-off (outbound-compliance §4).
 * 4. Every send site inspects the provider's answer: it destructures `error` and checks it.
 * 5. Every cold sender hands over the draft with the postal address and a working opt-out (lib/outreach-footer.ts), and
 *    refuses a draft that still holds a {{placeholder}} nobody filled in (TSK-59).
 *
 * TSK-75(b), how each Resend sender stands against Stop all (V1 item 4):
 * - Cold 1:1 outreach, the outreach sequence, and broadcasts: refused while Stop all is on.
 * - External, 1:1 to someone outside 434: the brand-book share follows Stop all (review 2026-12-09).
 * - Staff notices and cron alerts go only to 434's own team (task mentions, approvals, cron and watchdog alerts, digests,
 *   a lead's reply forwarded to its rep). They are allowed while Stop all is on: Stop all halts mail to the outside
 *   world, and these are how the team learns what is happening, the stop included. Still, each inspects its result.
 * - Operator: a command-line test send from a laptop, to the operator's own address.
 * - Exceptions, each with its own gate (named below and required to stay): the contact-form reply (approved for use
 *   while Stop all is on, lib/outbound-gates.ts), the agent's approved sends (lib/agent/send-email.ts `sendAllowed`),
 *   the sign-up welcome (WELCOME_EMAIL_ENABLED, and only after a confirmed double opt-in), and the Lead with Ops call
 *   request (production only).
 *
 * Run: tsx --test lib/__tests__/send-path-contract.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { POSTAL_ADDRESS } from "../email-templates/welcome"
import { outreachEmail, unfilledPlaceholders } from "../outreach-footer"
import { verifyUnsubscribe } from "../unsubscribe-token"

const ROOT = join(__dirname, "..", "..")
const SEND = /\.(emails|batch)\.send\(/g

type SendClass = "cold" | "marketing" | "external" | "staff" | "operator"

interface Sender {
  class: SendClass
  why: string
  /** The call that hands mail over inside the send loop, when the Resend call is wrapped (default: SEND). */
  dispatch?: RegExp
  /** Cold and marketing: the consent gate the file must call. */
  consent?: string
  /** Marketing: the per-recipient record that must follow each hand-off before the next one. */
  record?: RegExp
}

const SENDERS: Record<string, Sender> = {
  "app/api/admin/leads/[id]/send-outreach/route.ts": { class: "cold", why: "1:1 sales outreach to a lead", consent: "outreachConsentDecision(" },
  "lib/outreach-sequence.ts": { class: "cold", why: "the 3-step outreach sequence, enrolment and the weekday cron", consent: "consentDecision(" },
  "lib/broadcast-send.ts": {
    class: "marketing",
    why: "a branded broadcast to opted-in audiences (operator CLI, scripts/send-broadcast.ts)",
    dispatch: /await sender\.(batch|single)\(/g,
    consent: "BroadcastRecipient",
    record: /await record\(/,
  },
  "lib/brand-share-deps.ts": { class: "external", why: "a brand-book share to a vendor outside 434" },
  "app/api/webhooks/resend-inbound/route.ts": { class: "staff", why: "a lead's reply forwarded to the rep who sent the sequence" },
  "app/api/cron/outreach-sequence/route.ts": { class: "staff", why: "the outreach cron's run summary to the team" },
  "app/api/cron/content-exceptions/route.ts": { class: "staff", why: "content exceptions to their owners on the team" },
  "app/api/cron/cron-watchdog/route.ts": { class: "staff", why: "missed-cron alert to the team" },
  "app/api/cron/story-list/route.ts": { class: "staff", why: "the story list to the team" },
  "lib/notifications.ts": { class: "staff", why: "task mention and assignment notices to team members" },
  "lib/cohort-notification.ts": { class: "staff", why: "cohort deliverable notice to the team" },
  "lib/contact-form-notification.ts": { class: "staff", why: "new contact-form notice to the team" },
  "lib/content-approval-notification.ts": { class: "staff", why: "content-approval notice to the approver" },
  "lib/painpoint-notification.ts": { class: "staff", why: "new pain-point notice to the team" },
  "scripts/send-broadcast-test.ts": { class: "operator", why: "the operator's own test copy of a broadcast, from a laptop" },
}

/** Outside the classes above on purpose, each with the call that must stay in place as its own gate. */
const EXCEPTIONS: Record<string, { why: string; required: Array<[file: string, call: string]> }> = {
  "app/api/admin/contact-forms/[id]/reply/route.ts": {
    why: "the contact-form reply: approved for use while Stop all is on (lib/outbound-gates.ts); a send-capable user answers someone who wrote in",
    required: [["app/api/admin/contact-forms/[id]/reply/route.ts", "requireSendCapable()"]],
  },
  "lib/agent/review-server.ts": {
    why: "the agent's approved sends: Stop all, suppression and the per-path send flag through lib/agent/send-email.ts",
    required: [["lib/agent/review-server.ts", "sendApprovedEmail("], ["lib/agent/send-email.ts", "sendAllowed("]],
  },
  "lib/welcome-email.ts": {
    why: "the sign-up welcome: off unless WELCOME_EMAIL_ENABLED, sent only after a confirmed double opt-in, claimed once per brand",
    required: [["lib/welcome-email.ts", "welcomeEmailEnabled()"], ["lib/welcome-email.ts", "isSuppressed"]],
  },
}

/** Suppression and Mailchimp reads that must never be caught into a default. */
const CONSENT_READ = /\b(isSuppressed|suppressionReason|getSuppressedEmails|getMailchimpMemberProfile|getMailchimpSubscriberMap)\([^)]*\)\s*\.catch\(/
/** A catch around a consent read that only logs, so the send goes on. */
const LOG_ONLY_CONSENT_CATCH = /catch\s*(\(\s*\w*\s*\))?\s*\{\s*console\.\w+\([^\n]*consent[^\n]*\)\s*;?\s*\}/i

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    if (n === "node_modules" || n === "__tests__" || n.startsWith(".")) return []
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.(ts|tsx|mjs|js)$/.test(n) ? [p] : []
  })
}

const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8")
const sendFiles = ["app", "lib", "scripts"]
  .flatMap((d) => walk(join(ROOT, d)))
  .filter((f) => new RegExp(SEND.source).test(readFileSync(f, "utf8")))
  .map((f) => relative(ROOT, f).split(sep).join("/"))
  .sort()

const sites = (src: string, re: RegExp) => [...src.matchAll(new RegExp(re.source, "g"))].map((m) => m.index!)

test("the scan finds the send sites", () => {
  assert.ok(sendFiles.length >= 15, `only ${sendFiles.length} send files found`)
})

test("every file that hands mail to Resend is classified, and every entry still sends", () => {
  const listed = new Set([...Object.keys(SENDERS), ...Object.keys(EXCEPTIONS)])
  assert.deepEqual(sendFiles.filter((f) => !listed.has(f)), [], "classify the new send site in SENDERS or EXCEPTIONS")
  assert.deepEqual([...listed].filter((f) => !sendFiles.includes(f)).sort(), [], "remove the entry: the file no longer sends")
  for (const [f, e] of Object.entries(EXCEPTIONS)) {
    assert.ok(e.why.length > 20, `${f}: give a reason`)
    for (const [file, call] of e.required) assert.ok(read(file).includes(call), `${f}: its gate ${call} is gone from ${file}`)
  }
})

test("cold, marketing and external senders read Stop all before every hand-off", () => {
  const failures: string[] = []
  for (const [f, s] of Object.entries(SENDERS)) {
    if (!["cold", "marketing", "external"].includes(s.class)) continue
    const src = read(f)
    const at = sites(src, s.dispatch ?? SEND)
    if (!at.length) failures.push(`${f}: no hand-off ${s.dispatch ?? SEND} found`)
    for (const i of at) {
      const gate = Math.max(src.lastIndexOf("assertSendsRunning(", i), src.lastIndexOf("await running()", i))
      if (gate < 0) failures.push(`${f}@${i}: no Stop all read before the hand-off`)
    }
    if (!src.includes("assertSendsRunning(")) failures.push(`${f}: never calls assertSendsRunning(`)
  }
  assert.deepEqual(failures, [])
})

test("cold and marketing senders decide consent through the shared gate and fail closed", () => {
  const failures: string[] = []
  for (const [f, s] of Object.entries(SENDERS)) {
    if (s.class !== "cold" && s.class !== "marketing") continue
    const src = read(f)
    if (s.consent && !src.includes(s.consent)) failures.push(`${f}: no ${s.consent}`)
    if (CONSENT_READ.test(src)) failures.push(`${f}: a suppression or Mailchimp read is caught into a default`)
    if (LOG_ONLY_CONSENT_CATCH.test(src)) failures.push(`${f}: a consent catch only logs, so the send goes on`)
  }
  // The broadcast's recipients come from here: its opt-out and suppression reads must not fail open either.
  const recipients = read("lib/broadcast-recipients.ts")
  if (/(getMailchimpSubscriberMap|getSuppressedEmails)\(\)\s*\.catch\(/.test(recipients)) {
    failures.push("lib/broadcast-recipients.ts: a Mailchimp or suppression read is caught into a default")
  }
  assert.deepEqual(failures, [])
})

test("a marketing sender records each recipient inside the loop, right after each hand-off", () => {
  const failures: string[] = []
  for (const [f, s] of Object.entries(SENDERS)) {
    if (s.class !== "marketing") continue
    const src = read(f)
    const at = sites(src, s.dispatch ?? SEND)
    if (!at.length) failures.push(`${f}: no hand-off ${s.dispatch ?? SEND} found`)
    at.forEach((i, k) => {
      const next = k + 1 < at.length ? at[k + 1] : src.indexOf("\n}\n", i)
      if (!s.record || !s.record.test(src.slice(i, next))) failures.push(`${f}@${i}: no per-recipient record before the next hand-off`)
    })
  }
  assert.deepEqual(failures, [])
})

test("every send site inspects the provider's answer", () => {
  const failures: string[] = []
  for (const f of sendFiles) {
    const src = read(f)
    const at = sites(src, SEND)
    at.forEach((i, k) => {
      const head = src.slice(src.lastIndexOf("\n", i), i)
      if (!/const\s*\{[^}]*\berror\b[^}]*\}\s*=\s*await\s+[\w.()]*$/.test(head)) failures.push(`${f}@${i}: the result's error is not destructured`)
      // The check must follow this send, before the next one, within the statement block that holds it.
      const after = src.slice(i, Math.min(k + 1 < at.length ? at[k + 1] : src.length, i + 1500))
      if (!/if\s*\(\s*!?error\b/.test(after)) failures.push(`${f}@${i}: the error is never checked`)
    })
  }
  assert.deepEqual(failures, [])
})

test("every cold sender hands over the address and the opt-out, and refuses an unfinished draft first", () => {
  const failures: string[] = []
  for (const [f, s] of Object.entries(SENDERS)) {
    if (s.class !== "cold") continue
    const src = read(f)
    for (const i of sites(src, SEND)) {
      const before = src.slice(0, i)
      const built = before.lastIndexOf("= outreachEmail(lead.email, ")
      const checked = before.lastIndexOf("= unfilledPlaceholders(")
      if (built < 0) failures.push(`${f}@${i}: the email is not built by outreachEmail`)
      if (checked < 0 || checked > built) failures.push(`${f}@${i}: the draft's placeholders are not checked first`)
      const handed = src.slice(i, src.indexOf("})", i) + 1)
      if (!/\btext: mail\.text,/.test(handed)) failures.push(`${f}@${i}: sends something other than mail.text`)
      if (!/\bheaders: mail\.headers,/.test(handed)) failures.push(`${f}@${i}: sends without the opt-out headers`)
    }
    if (!/\btext: mail\.recordText,/.test(src)) failures.push(`${f}: the CRM's copy is not mail.recordText`)
  }
  const enrol = read("app/api/admin/leads/[id]/sequence/route.ts")
  const checked = enrol.indexOf("unfilledPlaceholders(subject, text)")
  if (checked < 0 || checked > enrol.indexOf("await runSequenceStep(")) failures.push("sequence: an unfinished draft can be enrolled")
  assert.deepEqual(failures, [])
})

test("an outreach email ends with the postal address and a link that opts out that person, and no one else", () => {
  const saved = process.env.UNSUBSCRIBE_SECRET
  process.env.UNSUBSCRIBE_SECRET = "made-up-test-secret"
  try {
    const mail = outreachEmail("Pat@Example.com", "Hi Pat,\n\nVery respectfully,\n434 MEDIA\n{{unsubscribe}}\n")
    const lines = mail.text.split("\n")
    assert.equal(lines.at(-2), POSTAL_ADDRESS)
    assert.ok(mail.text.startsWith("Hi Pat,\n\nVery respectfully,\n434 MEDIA\n\n—\n"), "the draft's own words are untouched")
    const link = lines.at(-1)!.replace("Unsubscribe: ", "")
    const url = new URL(link)
    assert.equal(url.pathname, "/api/unsubscribe")
    assert.ok(verifyUnsubscribe(url.searchParams.get("e")!, url.searchParams.get("t")!))
    assert.ok(!verifyUnsubscribe("someone-else@example.com", url.searchParams.get("t")!))
    assert.deepEqual(mail.headers, { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" })
    assert.ok(!mail.recordText.includes(url.searchParams.get("t")!), "the CRM's copy does not keep the person's signed link")
    assert.equal(mail.recordText, mail.text.replace(link, "{{unsubscribe_url}}"))
    // The same draft makes the same email, so a retry under one idempotency key is the same request.
    assert.deepEqual(outreachEmail("Pat@Example.com", "Hi"), outreachEmail("Pat@Example.com", "Hi"))
    // With no secret there is no link, and the builder throws rather than hand back an email without one.
    delete process.env.UNSUBSCRIBE_SECRET
    assert.throws(() => outreachEmail("pat@example.com", "Hi"), /UNSUBSCRIBE_SECRET/)
  } finally {
    if (saved === undefined) delete process.env.UNSUBSCRIBE_SECRET
    else process.env.UNSUBSCRIBE_SECRET = saved
  }
})

test("a draft nobody finished is named, and only the closing unsubscribe line is the sender's to fill", () => {
  assert.deepEqual(unfilledPlaceholders("A subject", "Body.\n{{unsubscribe}}"), [])
  assert.deepEqual(unfilledPlaceholders("A subject", "Book here: {{schedule}}\nSee {{proof:example}} or {{schedule}}\n{{ unsubscribe }}"), ["{{schedule}}", "{{proof:example}}"])
  assert.deepEqual(unfilledPlaceholders("For {{company}}", "Body."), ["{{company}}"])
  assert.deepEqual(unfilledPlaceholders("A subject", "Stop these here: {{unsubscribe}} today"), ["{{unsubscribe}}"])
})

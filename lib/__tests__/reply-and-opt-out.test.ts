/**
 * Offline. What happens when someone writes back or opts out:
 * - a reply to a sequence email finds its lead, whatever case the address arrives in (lib/sequence-reply-address.ts);
 * - a bounce or a spam complaint outranks a softer opt-out and is never overwritten by one (lib/suppression-record.ts);
 * - an enquiry that was not saved is never answered as sent, and a reply to one goes only to the address on it.
 * Invented ids, on reserved domains.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { leadIdFromRecipients, matchReplyLead, sequenceReplyAddress } from "../sequence-reply-address"
import { strongestReason, suppressionChange } from "../suppression-record"
import { HARD_SUPPRESSIONS } from "../outbound-gates"

const src = (p: string) => readFileSync(join(__dirname, "..", "..", p), "utf8")
const DOMAIN = "inbound.example.test"
const ID = "aB3dEfGh1JkLmN0pQrSt"

test("a reply address gives back exactly the id it was made from", () => {
  assert.equal(leadIdFromRecipients([sequenceReplyAddress(ID, DOMAIN)], DOMAIN), ID)
  assert.equal(leadIdFromRecipients([`"Ana" <Reply+${ID}@INBOUND.example.TEST>`], DOMAIN), ID)
  assert.equal(leadIdFromRecipients([`other@example.test, reply+${ID}@${DOMAIN}`], ` ${DOMAIN.toUpperCase()} `), ID)
})

test("only our own reply address counts", () => {
  for (const to of [`reply+${ID}@other.test`, `noreply+${ID}@${DOMAIN}`, `reply+@${DOMAIN}`, `x reply+${ID}@${DOMAIN}`, "", "reply+x"]) {
    assert.equal(leadIdFromRecipients([to], DOMAIN), null, to)
  }
  for (const none of [undefined, "", "  "]) assert.equal(leadIdFromRecipients([`reply+${ID}@${DOMAIN}`, `reply+${ID}@`], none), null)
})

test("a mail system that lowercased the address still finds the one lead it can mean", async () => {
  const lead = { id: ID }
  const read = (active: { id: string }[]) => ({ byId: async (id: string) => (id === ID ? lead : null), active: async () => active })
  assert.equal(await matchReplyLead(ID, read([])), lead)
  assert.equal(await matchReplyLead(ID.toLowerCase(), read([{ id: "other" }, lead])), lead)
  assert.equal(await matchReplyLead(ID.toLowerCase(), read([])), null)
  assert.equal(await matchReplyLead(ID.toLowerCase(), read([lead, { id: ID.toUpperCase() }])), null, "two could be meant")
})

test("the reply route and the sender use the one address module", () => {
  const route = src("app/api/webhooks/resend-inbound/route.ts")
  assert.match(route, /leadIdFromRecipients\(rcpts, process\.env\.SEQUENCE_INBOUND_DOMAIN\)/)
  assert.match(route, /matchReplyLead\(leadId, \{ byId: getLeadById, active: /)
  assert.match(src("lib/outreach-sequence.ts"), /sequenceReplyAddress\(leadId, domain\)/)
})

const AT = "2026-12-28T12:00:00.000Z"

test("a bounce or complaint outranks a softer opt-out, in either order", () => {
  for (const hard of HARD_SUPPRESSIONS) {
    // Opted out first, then complained: the first reason stands (its Mailchimp opt-out may be waiting), the hard one is added.
    const added = suppressionChange({ reason: "unsubscribe-link", ts: "2026-12-01" }, hard, AT, { replace: false })
    assert.deepEqual(added, { hard_reason: hard, hard_at: AT })
    assert.equal(strongestReason({ reason: "unsubscribe-link", ...added }), hard)
    // Complained first, then clicked unsubscribe: the click is recorded and the complaint is kept.
    const clicked = suppressionChange({ reason: hard, ts: "2026-12-01" }, "unsubscribe-link", AT, { replace: true })
    assert.deepEqual(clicked, { reason: "unsubscribe-link", ts: AT, hard_reason: hard, hard_at: "2026-12-01" })
    assert.equal(strongestReason({ reason: hard, ...clicked }), hard)
  }
})

test("an existing opt-out is otherwise left as it is, and a new address is written once", () => {
  assert.deepEqual(suppressionChange(undefined, "resend-bounce", AT, { replace: false }), { reason: "resend-bounce", ts: AT })
  assert.equal(suppressionChange({ reason: "unsubscribe-link" }, "mailchimp-unsubscribed", AT, { replace: false }), null)
  assert.equal(suppressionChange({ reason: "resend-complaint" }, "resend-bounce", AT, { replace: false }), null)
  assert.equal(suppressionChange({ reason: "unsubscribe-link", hard_reason: "resend-complaint" }, "resend-bounce", AT, { replace: false }), null)
  assert.deepEqual(suppressionChange({ reason: "x", hard_reason: "resend-complaint", hard_at: "a" }, "unsubscribe-link", AT, { replace: true }), { reason: "unsubscribe-link", ts: AT })
})

test("a suppression with no reason still counts as one", () => {
  assert.equal(strongestReason({}), "unknown")
  assert.equal(strongestReason({ reason: "  " }), "unknown")
  assert.equal(strongestReason({ reason: " unsubscribe-link " }), "unsubscribe-link")
})

test("both writers and the reader go through the one rule", () => {
  const store = src("lib/firestore-suppression.ts")
  assert.equal(store.match(/suppressionChange\(/g)?.length, 2)
  assert.match(store, /return strongestReason\(doc\.data\(\) \?\? \{\}\)/)
  assert.match(store, /runTransaction/)
})

test("an enquiry that was not saved is answered with an error, before the thank-you", () => {
  const route = src("app/api/contact-form/route.ts")
  const failed = route.indexOf("if (!result.success)")
  assert.ok(failed > route.indexOf("await saveContactForm(submission)"))
  assert.match(route.slice(failed, failed + 400), /status: 500/)
  assert.ok(failed < route.indexOf("Contact form submission successful"))
})

test("a reply to an enquiry goes only to the address on it, and never to one that bounced or complained", () => {
  const route = src("app/api/admin/contact-forms/[id]/reply/route.ts")
  const send = route.indexOf("getResend().emails.send(")
  for (const gate of ["await getContactFormById(id)", "to.toLowerCase() !== form.email.toLowerCase().trim()", "HARD_SUPPRESSIONS.includes(reason)"]) {
    const at = route.indexOf(gate)
    assert.ok(at > 0 && at < send, gate)
  }
  assert.match(route.slice(0, send), /catch[\s\S]*status: 503/)
})

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { INTAKE_FROM, INTAKE_REPLY_TO } from "../agent/intake"
import { DEFAULT_FROM, INQUIRY_REPLY_ADDRESS, OUTREACH_FROM, assertInquirySender, assertVerifiedSender } from "../resend"

// Answers to an inquiry come from the address the person can write back to (register IMP-17); everything else stays on
// the sending subdomain.

test("the agent's reply comes from, and is answered at, the same address", () => {
  assert.equal(INQUIRY_REPLY_ADDRESS, "build@434media.com")
  assert.equal(INTAKE_FROM, "434 Media <build@434media.com>")
  assert.equal(INTAKE_REPLY_TO, INQUIRY_REPLY_ADDRESS)
  assertInquirySender(INTAKE_FROM)
  assertInquirySender("Pat Example from 434 Media <build@434media.com>")
  assertInquirySender("build@434media.com")
})

test("an inquiry answer is refused from any other address", () => {
  for (const from of ["434 Media <hello@send.434media.com>", "434 Media <hello@434media.com>", "x <build@434media.com.example.test>", "build@434media.com <x@example.test>", ""]) {
    assert.throws(() => assertInquirySender(from), /must use the inquiry reply address/, from)
  }
})

test("cold, bulk and system email stay on the subdomain, and cannot use the company's own domain", () => {
  for (const from of [DEFAULT_FROM, OUTREACH_FROM]) {
    assertVerifiedSender(from)
    assert.match(from, /@send\.434media\.com>$/)
  }
  assert.throws(() => assertVerifiedSender(INTAKE_FROM), /must use the verified Resend domain/)
})

test("a reply written by hand in the inbox uses the same address", () => {
  const route = readFileSync(join(__dirname, "../../app/api/admin/contact-forms/[id]/reply/route.ts"), "utf8")
  assert.match(route, /assertInquirySender\(from\)/)
  assert.doesNotMatch(route, /RESEND_DOMAIN|OUTREACH_FROM/)
})

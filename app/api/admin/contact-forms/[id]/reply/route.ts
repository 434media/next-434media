import { type NextRequest, NextResponse } from "next/server"
import { requireSendCapable } from "@/lib/auth"
import { getContactFormById } from "@/lib/firestore-contact-forms"
import { suppressionReason } from "@/lib/firestore-suppression"
import { HARD_SUPPRESSIONS, assertSendsRunning, isSendsStopped } from "@/lib/outbound-gates"
import { getResend, OUTREACH_FROM, RESEND_DOMAIN, assertVerifiedSender } from "@/lib/resend"
import { recordMessage } from "@/lib/core-model/messages-server"
import { contactFormReplyMessage } from "@/lib/core-model/message-paths"

// POST /api/admin/contact-forms/[id]/reply
// Body: { to, subject, body }
//
// A hand-written answer to a website inquiry, from "Write reply" on an arrival in the People Inbox. One inquiry gets one
// reply: the agent's draft for it is set aside before this one goes (setAsideDraft), and this one is refused when the
// agent's has gone, is going or may have gone. Nothing goes while Stop all is on or its switch cannot be read: it is read
// before the draft is touched and again at the send. Resend sends from OUTREACH_FROM with the sender's name; reply-to is
// the sender, so the answer comes back to them. The reply is recorded as a message, then the arrival leaves the People
// Inbox exactly as after an approved draft (closeArrivalLive: saved as a contact). The close never fails the request:
// the email has gone, and `closed: false` tells the page to say so.

export const runtime = "nodejs"
export const maxDuration = 30

// Linear-time email check — domain labels exclude '.' to avoid polynomial
// backtracking (the dot is matched only by the literal \.).
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/

interface ReplyBody {
  to: string
  subject: string
  body: string
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireSendCapable()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params

  let body: Partial<ReplyBody>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const to = typeof body.to === "string" ? body.to.trim() : ""
  const subject = typeof body.subject === "string" ? body.subject.trim() : ""
  const emailBody = typeof body.body === "string" ? body.body : ""

  if (!to || !EMAIL_RE.test(to)) {
    return NextResponse.json({ error: "Valid `to` address is required" }, { status: 400 })
  }
  if (!subject) {
    return NextResponse.json({ error: "Subject is required" }, { status: 400 })
  }
  if (!emailBody.trim()) {
    return NextResponse.json({ error: "Body cannot be empty" }, { status: 400 })
  }

  // The answer goes to the person who wrote, at the address on their inquiry, and never to an address that bounced or
  // whose owner reported our email as spam. An ordinary opt-out does not stop it: they wrote to us. A read that fails
  // sends nothing.
  try {
    const form = await getContactFormById(id)
    if (!form) return NextResponse.json({ error: "That inquiry no longer exists" }, { status: 404 })
    if (to.toLowerCase() !== form.email.toLowerCase().trim()) {
      return NextResponse.json({ error: "Not sent: a reply goes only to the address on the inquiry" }, { status: 400 })
    }
    const reason = await suppressionReason(to)
    if (reason !== null && HARD_SUPPRESSIONS.includes(reason)) {
      return NextResponse.json({ error: "Not sent: this address bounced, or its owner reported our email as spam" }, { status: 409 })
    }
  } catch (err) {
    console.error(`[POST /api/admin/contact-forms/${id}/reply] checks failed:`, err)
    return NextResponse.json({ error: "Not sent: the address could not be checked. Try again shortly." }, { status: 503 })
  }

  // Personalized sender — recipient sees "Jesse Hernandez from 434 Media
  // <hello@…>" rather than a generic "434media" tag. Same verified address
  // (hello@send.434media.com), just a different display name. Falls back to
  // the impersonal OUTREACH_FROM if session.name isn't populated.
  const senderName = auth.session.name?.trim()
  const from = senderName
    ? `${senderName} from 434 Media <hello@${RESEND_DOMAIN}>`
    : OUTREACH_FROM
  assertVerifiedSender(from)
  const replyTo = auth.session.email

  // Stop all first, so a stop leaves the agent's draft as it was.
  try {
    await assertSendsRunning()
  } catch (err) {
    if (!isSendsStopped(err)) throw err
    return NextResponse.json({ error: err.message, code: err.code }, { status: 409 })
  }

  // Set aside first, send second, so the agent's draft can never go in between. Only the founder sees drafts: these
  // answers go to anyone who may send, so they never say whether there is one.
  const { closeArrivalLive, setAsideDraft } = await import("@/lib/agent/review-server")
  try {
    const { askPersonOf } = await import("@/lib/ask/server")
    if (!(await setAsideDraft(id, (await askPersonOf(auth.session)).person.actor ?? "system"))) {
      return NextResponse.json(
        { error: "Not sent: a reply to this inquiry has already gone, or may have. Reload the inbox; if the inquiry is still there, that reply needs checking first." },
        { status: 409 },
      )
    }
  } catch (err) {
    console.error(`[POST /api/admin/contact-forms/${id}/reply] set aside failed:`, err)
    return NextResponse.json({ error: "Not sent: the inquiry could not be checked. Try again shortly." }, { status: 503 })
  }

  let emailId: string
  try {
    await assertSendsRunning()
    const { data, error } = await getResend().emails.send({
      from,
      to,
      replyTo,
      subject,
      text: emailBody,
    })
    if (error) {
      throw new Error(error.message ?? JSON.stringify(error))
    }
    if (!data?.id) {
      throw new Error("Resend returned no email id")
    }
    emailId = data.id
  } catch (err) {
    if (isSendsStopped(err)) return NextResponse.json({ error: err.message, code: err.code }, { status: 409 })
    console.error(`[POST /api/admin/contact-forms/${id}/reply] Resend error:`, err)
    // The inquiry stays in the inbox and can be answered again; any draft stays set aside.
    const why = err instanceof Error ? err.message : "the email service did not answer"
    return NextResponse.json(
      { error: `Your reply is not confirmed as sent (${why}). The inquiry is still in the inbox, so you can try again. Any agent draft for it will not be sent.` },
      { status: 502 },
    )
  }

  // The CRM keeps the full text (V1 item 4): the reply as sent, as its own record linked to the person by address.
  const record = await recordMessage(
    contactFormReplyMessage({ from, to, replyTo, subject, text: emailBody, messageId: emailId, at: new Date().toISOString(), sentBy: auth.session.email }),
  )

  const { viewerOf } = await import("@/lib/core-model/route-helpers")
  const closed = await closeArrivalLive({ arrival: { formId: id } }, auth.session.email, await viewerOf(auth.session))

  return NextResponse.json({ success: true, emailId, closed: closed.closed, recorded: record.recorded })
}

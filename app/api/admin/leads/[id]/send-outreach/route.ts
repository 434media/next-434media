import { type NextRequest, NextResponse } from "next/server"
import { requireSendCapable } from "@/lib/auth"
import { requireStepUpIfFounder } from "@/lib/founder-step-up-server"
import { getResend, OUTREACH_FROM, assertVerifiedSender } from "@/lib/resend"
import {
  getLeadById,
  updateLead,
  appendLeadActivity,
  recordResendEmailId,
} from "@/lib/firestore-leads"
import { suppressionReason } from "@/lib/firestore-suppression"
import { getMailchimpMemberProfile } from "@/lib/mailchimp-analytics"
import { coldOutreachGateForLead } from "@/lib/prospecting/scorer"
import { assertSendsRunning, isSendsStopped, lookupWall, outreachConsentDecision, type OutreachConsentReaders } from "@/lib/outbound-gates"
import { recordMessage } from "@/lib/core-model/messages-server"
import { leadOutreachMessage } from "@/lib/core-model/message-paths"
import { outreachEmail, unfilledPlaceholders, type OutreachEmail } from "@/lib/outreach-footer"
import { centralDay } from "@/lib/task-rule"

export const runtime = "nodejs"
export const maxDuration = 30

// The live consent readers: the suppression list and every Mailchimp audience. Either may throw; the decision refuses.
const outreachConsentReaders: OutreachConsentReaders = {
  suppressionReason,
  mailchimp: async (email) => {
    const mc = await getMailchimpMemberProfile(email)
    return { statuses: mc.audiences.map((a) => a.status), lookupFailed: mc.lookupFailed }
  },
}

// Default follow-up window: if there's no reply in 5 business days, surface
// the lead in the Follow-ups Due chip on the leads tab.
const FOLLOWUP_DAYS = 5

interface SendBody {
  subject: string
  body?: string // optional override; defaults to lead.outreach_draft
  /** Deliberate, logged override to send a 1:1 message to a marketing opt-out.
   *  Never overrides a hard bounce (cleaned, or a bounce or complaint suppression), nor an unreadable consent. */
  overrideOptOut?: boolean
}

// POST /api/admin/leads/[id]/send-outreach
// Body: { subject: string, body?: string }
//
// Sends the lead's outreach via Resend, persists tracking metadata, flips
// status to `contacted`, and schedules the follow-up window. Reply-to is
// set to the sending rep so replies route directly to them, not to a
// shared transactional inbox.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireSendCapable()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  // The founder's own session confirms with Touch ID before an email goes out; no one else is asked.
  const step = await requireStepUpIfFounder("send", "POST /api/admin/leads/[id]/send-outreach", auth.session)
  if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })
  const { id } = await ctx.params

  let body: Partial<SendBody>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const subject = typeof body.subject === "string" ? body.subject.trim() : ""
  if (!subject) {
    return NextResponse.json({ error: "subject is required" }, { status: 400 })
  }

  const lead = await getLeadById(id)
  if (!lead) return NextResponse.json({ error: "Lead not found" }, { status: 404 })

  const emailBody = (typeof body.body === "string" ? body.body : lead.outreach_draft || "").trim()
  if (!emailBody) {
    return NextResponse.json(
      { error: "No outreach draft to send. Generate or write one first." },
      { status: 400 },
    )
  }

  const unfilled = unfilledPlaceholders(subject, emailBody)
  if (unfilled.length) {
    return NextResponse.json({ error: `Not sent: fill in ${unfilled.join(", ")} first.`, code: "unfilled_placeholder" }, { status: 400 })
  }

  if (!lead.email) {
    return NextResponse.json({ error: "Lead has no email address" }, { status: 400 })
  }

  // Cap defensive: don't send to leads we've already converted/archived
  if (lead.status === "converted" || lead.status === "archived") {
    return NextResponse.json(
      { error: `Cannot send to a ${lead.status} lead` },
      { status: 400 },
    )
  }

  // Jurisdiction gate: cold outbound is sent only to prospects in the United
  // States (master 5.3). A cold lead (source "prospected" or "partner") must read as the US
  // by its country, else its location; blank or unknown is blocked. Warm and
  // inbound leads pass ungated. No override: this is policy, not consent.
  const jurisdiction = coldOutreachGateForLead(lead)
  if (!jurisdiction.allowed) {
    console.warn(`[send-outreach] blocked cold send to lead ${id}: ${jurisdiction.reason}`)
    return NextResponse.json(
      { error: `Not sent. ${jurisdiction.reason}`, code: "jurisdiction" },
      { status: 403 },
    )
  }

  // The Lookup wall (TSK-117): no outreach to a person in the Lookup, and no override. An unreadable answer refuses.
  const lookup = await lookupWall(lead.email)
  if (lookup.kind !== "send") {
    if (lookup.kind === "hold") console.error(`[send-outreach] lead ${id}: ${lookup.why}`)
    return NextResponse.json(
      {
        error: lookup.kind === "refuse" ? `Not sent: ${lookup.why}.` : `Not sent: the Removed list could not be checked (${lookup.why}). Try again shortly.`,
        code: lookup.code,
      },
      { status: 409 },
    )
  }

  // Consent + deliverability gate (outbound-compliance §2; review 2026-12-09, M1), through outreachConsentDecision:
  //   - a suppression or Mailchimp read that fails → refused (409), no override: never send on an unread answer.
  //   - cleaned in Mailchimp, or a hard-bounce or complaint suppression → refused (409), no override.
  //   - unsubscribed, or any other suppression (a marketing opt-out) → refused unless the rep explicitly overrides,
  //     since a 1:1 sales message is a deliberate exception, not a campaign. Overrides are logged below.
  const overrideOptOut = body.overrideOptOut === true
  const consent = await outreachConsentDecision(lead.email, outreachConsentReaders, overrideOptOut)
  if (consent.kind === "refuse") {
    const error =
      consent.code === "hard_bounce"
        ? `${lead.email} hard-bounced or reported spam (${consent.why}). Outreach is blocked to protect deliverability.`
        : consent.code === "opted_out"
          ? `${lead.email} opted out of marketing email. This is a 1:1 sales message — resend with overrideOptOut to send anyway.`
          : `Not sent: ${lead.email}'s consent could not be read (${consent.why}). Try again shortly.`
    if (consent.code === "consent_unreadable") console.error(`[send-outreach] lead ${id}: ${consent.why}`)
    return NextResponse.json(
      { error, code: consent.code, ...(consent.canOverride ? { canOverride: true } : {}) },
      { status: 409 },
    )
  }
  const optedOutOverridden = consent.overridden

  // Pick sender: outreach default, validated against verified domain
  const from = process.env.LEAD_OUTREACH_FROM || OUTREACH_FROM
  assertVerifiedSender(from)

  const replyTo = auth.session.email // replies route to the sending rep

  // The postal address and a working opt-out go on every outreach email. No link, no send.
  let mail: OutreachEmail
  try {
    mail = outreachEmail(lead.email, emailBody)
  } catch (err) {
    console.error(`[send-outreach] lead ${id}: no opt-out link:`, err instanceof Error ? err.message : "unknown")
    return NextResponse.json({ error: "Not sent: the unsubscribe link could not be made.", code: "no_opt_out" }, { status: 500 })
  }

  // Stop all (V1 item 4), read immediately before the send.
  try {
    await assertSendsRunning()
  } catch (err) {
    if (!isSendsStopped(err)) throw err
    return NextResponse.json({ error: err.message, code: err.code }, { status: 409 })
  }

  let emailId: string
  try {
    const { data, error } = await getResend().emails.send({
      from,
      to: lead.email,
      replyTo,
      subject,
      text: mail.text,
      headers: mail.headers,
    })
    if (error) {
      throw new Error(error.message ?? JSON.stringify(error))
    }
    if (!data?.id) {
      throw new Error("Resend returned no email id")
    }
    emailId = data.id
  } catch (err) {
    console.error(`[POST /api/admin/leads/${id}/send-outreach] Resend error:`, err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to send outreach" },
      { status: 502 },
    )
  }

  const now = new Date()
  // The CRM keeps the full text (V1 item 4): the message as sent, as its own record. The lead keeps only its id.
  const record = await recordMessage(
    leadOutreachMessage({ from, to: lead.email, replyTo, subject, text: mail.recordText, messageId: emailId, at: now.toISOString(), sentBy: auth.session.email, source: lead.source }),
  )

  // Schedule the follow-up reminder, counted from the day it is in San Antonio
  const followUp = new Date(`${centralDay(now)}T00:00:00Z`)
  followUp.setUTCDate(followUp.getUTCDate() + FOLLOWUP_DAYS)
  const followUpDate = followUp.toISOString().split("T")[0]

  try {
    // resend_email_id is the join key for the engagement webhook to find
    // this lead when opens/clicks come back. Set server-side only — the
    // public PATCH route's whitelist intentionally excludes this field.
    const updated = await updateLead(id, {
      status: "contacted",
      last_contacted_at: now.toISOString(),
      next_followup_date: followUpDate,
      resend_email_id: emailId,
    })
    // Accumulate the id into the lead's send history so opens/clicks on this
    // send resolve even after a later send overwrites resend_email_id.
    await recordResendEmailId(id, emailId)
    // Timeline event — more meaningful than the auto status_changed log.
    // Best-effort; the send + update already succeeded.
    await appendLeadActivity(id, {
      type: "outreach_sent",
      actor: auth.session.email,
      detail: `Sent “${subject}” · follow-up ${followUpDate}${optedOutOverridden ? " · ⚠ sent despite marketing opt-out" : ""}`,
    }).catch(() => {})
    return NextResponse.json({ success: true, lead: updated, emailId, recorded: record.recorded })
  } catch (err) {
    console.error(`[POST /api/admin/leads/${id}/send-outreach] persist error:`, err)
    // Email already went out — surface a clear partial-success error.
    return NextResponse.json(
      {
        error: "Email sent but lead update failed. Manually update the lead to status=contacted.",
        emailId,
      },
      { status: 500 },
    )
  }
}

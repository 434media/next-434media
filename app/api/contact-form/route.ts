import { NextResponse, after } from "next/server"
import { saveContactForm } from "@/lib/firestore-contact-forms"
import { notifyNewContactForm } from "@/lib/contact-form-notification"
import { lookupForArrival } from "@/lib/core-model/company-lookup-server"
import { intakeOnArrival } from "@/lib/agent/intake-server"
import { requireHumanRequest } from "@/lib/botid-guard"
import { BUDGET_RANGES, ORGANIZATION_TYPES, REQUEST_OPTIONS, isOneOf } from "@/lib/start-a-production"

// The intake run (V1 item 4, the proof slice) runs in `after()`, inside this function's time.
export const maxDuration = 300

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "")

export async function POST(request: Request) {
  try {
    // BotID guard — block automated submissions before doing any work
    const human = await requireHumanRequest()
    if (!human.ok) return human.response

    const body = await request.json()
    const firstName = text(body.firstName)
    const lastName = text(body.lastName)
    const company = text(body.company)
    const email = text(body.email)
    const phoneNumber = text(body.phoneNumber)
    const message = text(body.message)
    // "Start a production" intake fields (master 9.5)
    const role = text(body.role)
    const timeline = text(body.timeline)
    const referralSource = text(body.referralSource)
    const { organizationType, requestType, budgetRange } = body

    if (!firstName || !lastName || !company || !email || !role || !message || !timeline || !referralSource) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 })
    }
    if (
      !isOneOf(ORGANIZATION_TYPES, organizationType) ||
      !isOneOf(REQUEST_OPTIONS, requestType) ||
      !isOneOf(BUDGET_RANGES, budgetRange)
    ) {
      return NextResponse.json({ error: "Invalid selection" }, { status: 400 })
    }

    const submission = {
      firstName,
      lastName,
      company,
      email,
      phone: phoneNumber,
      message,
      role,
      organizationType,
      requestType,
      timeline,
      budgetRange,
      referralSource,
      source: "434Media",
      created_at: new Date().toISOString(),
    }
    const result = await saveContactForm(submission)
    // Not saved means nobody will ever see it: say so, so the form keeps what was typed and asks for another try.
    if (!result.success) {
      return NextResponse.json({ error: "Your message could not be sent" }, { status: 500 })
    }

    // Best-effort admin notification — never blocks or fails the submission.
    await notifyNewContactForm({ id: result.id, ...submission })
    // The company lookup, after the response is sent: a business address's company is looked up once by its
    // domain (free-mail and 434's own skipped, capped, logged), so the arrival is graded on the real company.
    // Best-effort: a failure here never touches the submission.
    after(async () => {
      try {
        await lookupForArrival({ email, company, source: "web", activity_id: result.id ? `contact_forms:${result.id}` : undefined })
      } catch (err) {
        console.error("[contact-form] company lookup failed:", err)
      }
      // Intake on the engine, in draft (V1 item 4): only when the kill switch's intake mode admits this arrival
      // (it ships "off"). Drafts a reply for the founder-review queue; sends nothing. A task left queued is picked
      // up by the agent sweep.
      if (result.id) {
        try {
          await intakeOnArrival({ formId: result.id, email })
        } catch (err) {
          console.error("[contact-form] intake run failed:", err)
        }
      }
    })

    return NextResponse.json({ message: "Contact form submission successful" }, { status: 200 })
  } catch (error) {
    console.error("Error submitting contact form:", error)
    return NextResponse.json({ error: "An error occurred while submitting the contact form" }, { status: 500 })
  }
}

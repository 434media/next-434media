import { NextResponse, after } from "next/server"
import { requireHumanRequest } from "@/lib/botid-guard"
import { isEmailShape } from "@/lib/email-shape"
import { queueWelcomeOnConfirm } from "@/lib/firestore-welcome-pending"
import { subscribeEmail } from "@/lib/newsletter-subscribe"
import { tagsForSource, brandTag } from "@/lib/mailchimp-tags"

/**
 * POST — capture email in exchange for the SDOH Impact Report PDF download.
 *
 * If the visitor also opts into the newsletter we treat it as a full signup
 * (brand:sdoh + source:newsletter), pending until they confirm (SP-7). If they only want the report we
 * record them as transactional (brand:sdoh, no marketing consent). The
 * "downloaded the report" signal is preserved on the Firestore record
 * (source = "SDOH-Impact-Report"), not as a Mailchimp tag.
 */
export async function POST(request: Request) {
  try {
    // BotID guard first, through the shared helper: blocks bots and fails closed if the check itself errors.
    const human = await requireHumanRequest()
    if (!human.ok) return human.response

    const { email, subscribeToNewsletter } = await request.json()
    // The address's shape, checked on the server (SP-7): one "@", a dotted domain, no spaces, 254 characters at most.
    if (typeof email !== "string" || !isEmailShape(email.trim())) {
      return NextResponse.json({ error: "Valid email is required" }, { status: 400 })
    }

    const tags = subscribeToNewsletter
      ? tagsForSource("email_signups", { brand: "sdoh" })
      : [brandTag("sdoh")]

    const result = await subscribeEmail({
      email,
      source: "SDOH-Impact-Report",
      tags,
      status: subscribeToNewsletter ? "pending" : "transactional",
      mergeFields: { SOURCE: "SDOH Impact Report" },
    })

    // The member starts "pending" (subscribeEmail's default; SP-7, review 2026-12-09 M2). No welcome now: a
    // pending-welcome row is left, after the response, and the welcome goes when the person confirms in Mailchimp's
    // email (lib/mailchimp-welcome-on-confirm.ts). Not when the sign-up itself was not stored: Firestore is the record
    // the Mailchimp push reads.
    // Only for a newsletter opt-in: a report download alone is transactional and gets no welcome.
    if (subscribeToNewsletter && !result.warnings.includes("Firestore save failed")) {
      after(() => queueWelcomeOnConfirm({ email, brand: "sdoh" }))
    }

    // Timestamp-based token authorizing the PDF download; expires in 5 minutes.
    const downloadToken = Buffer.from(
      JSON.stringify({ email: email.toLowerCase().trim(), exp: Date.now() + 5 * 60 * 1000 }),
    ).toString("base64")

    return NextResponse.json({
      success: true,
      downloadToken,
      message: "Email saved successfully",
      warnings: result.warnings.length > 0 ? result.warnings : undefined,
    })
  } catch (error) {
    console.error("[SDOH Impact Report] Error:", error)
    return NextResponse.json({ error: "Failed to process request" }, { status: 500 })
  }
}

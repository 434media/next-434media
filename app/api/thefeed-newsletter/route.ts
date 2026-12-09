import { NextResponse, after } from "next/server"
import { subscribeEmail } from "@/lib/newsletter-subscribe"
import { tagsForSource } from "@/lib/mailchimp-tags"
import { requireHumanRequest } from "@/lib/botid-guard"
import { isEmailShape } from "@/lib/email-shape"
import { queueWelcomeOnConfirm } from "@/lib/firestore-welcome-pending"

// The Feed's signup (/thefeed/[slug] footer). A Digital Canvas signup, as it was
// when the Feed lived on that site. See app/api/newsletter/route.ts for the pattern.
export async function POST(request: Request) {
  try {
    const human = await requireHumanRequest()
    if (!human.ok) return human.response

    const { email } = await request.json()
    // The address's shape, checked on the server (SP-7): one "@", a dotted domain, no spaces, 254 characters at most.
    if (typeof email !== "string" || !isEmailShape(email.trim())) {
      return NextResponse.json({ error: "Valid email is required" }, { status: 400 })
    }

    const result = await subscribeEmail({
      email,
      source: "DigitalCanvas",
      tags: tagsForSource("email_signups", { brand: "digitalcanvas" }),
    })

    // The member starts "pending" (subscribeEmail's default; SP-7, review 2026-12-09 M2). No welcome now: a
    // pending-welcome row is left, after the response, and the welcome goes when the person confirms in Mailchimp's
    // email (lib/mailchimp-welcome-on-confirm.ts). Not when the sign-up itself was not stored: Firestore is the record
    // the Mailchimp push reads.
    if (!result.warnings.includes("Firestore save failed")) {
      after(() => queueWelcomeOnConfirm({ email, brand: "thefeed" }))
    }

    return NextResponse.json(
      {
        message: "Newsletter subscription successful",
        warnings: result.warnings.length > 0 ? result.warnings : undefined,
        mailchimpEnabled: result.mailchimpEnabled,
      },
      { status: 200 },
    )
  } catch (error) {
    console.error("Error subscribing to newsletter:", error)
    return NextResponse.json({ error: "An error occurred while subscribing to the newsletter" }, { status: 500 })
  }
}

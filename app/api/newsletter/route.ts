import { NextResponse, after } from "next/server"
import { subscribeEmail } from "@/lib/newsletter-subscribe"
import { tagsForSource } from "@/lib/mailchimp-tags"
import { requireHumanRequest } from "@/lib/botid-guard"
import { isEmailShape } from "@/lib/email-shape"
import { sendWelcomeEmail } from "@/lib/welcome-email"

// 434 Media newsletter signup. Tags + Mailchimp/Firestore writes are handled by
// the shared subscribeEmail() helper (canonical tags via tagsForSource).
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
      source: "434Media",
      tags: tagsForSource("email_signups", { brand: "434media" }),
    })

    // The welcome goes after the response, so the form never waits on it and a failed send never fails the sign-up.
    // Not when the sign-up itself was not stored: Firestore is the record the Mailchimp push reads.
    if (!result.warnings.includes("Firestore save failed")) {
      after(() => sendWelcomeEmail({ email, brand: "434media" }))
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

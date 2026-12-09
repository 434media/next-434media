import { createHash } from "node:crypto"
import { getMailchimpConfig } from "./mailchimp-config"
import { confirmedWelcomeBrands } from "./mailchimp-webhook"
import { sendWelcomeEmail } from "./welcome-email"

/**
 * The brand-site welcome, sent when a double opt-in sign-up is confirmed (SP-7). Called by the Mailchimp webhook
 * (app/api/webhooks/mailchimp/route.ts) after it answers a `subscribe` event in the 434 Media audience.
 *
 * The event is only a prompt: the member is read back from Mailchimp, and a welcome goes out only when the member is
 * "subscribed" now and carries a brand site's sign-up tag (confirmedWelcomeBrands). The send is sendWelcomeEmail, as
 * for every other sign-up welcome: suppression, one welcome per brand per address, the signed unsubscribe link, and
 * the WELCOME_EMAIL_ENABLED kill switch. Uses the existing MAILCHIMP_API_KEY; no new secret.
 *
 * Never throws. No address in any log line.
 */
export async function welcomeOnConfirm(email: string, audienceId: string): Promise<void> {
  const config = getMailchimpConfig()
  if (!config) {
    console.warn("[mailchimp-welcome-on-confirm] MAILCHIMP_API_KEY is not set; no welcome")
    return
  }
  try {
    const hash = createHash("md5").update(email.trim().toLowerCase()).digest("hex")
    const res = await fetch(
      `https://${config.serverPrefix}.api.mailchimp.com/3.0/lists/${encodeURIComponent(audienceId)}/members/${hash}?fields=status,tags`,
      { headers: { Authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(10_000) },
    )
    if (!res.ok) {
      console.error(`[mailchimp-welcome-on-confirm] member lookup returned ${res.status}; no welcome`)
      return
    }
    const brands = confirmedWelcomeBrands(await res.json().catch(() => null))
    for (const brand of brands) {
      const outcome = await sendWelcomeEmail({ email, brand })
      console.log(`[mailchimp-welcome-on-confirm] ${brand} welcome: ${outcome}`)
    }
  } catch (err) {
    console.error("[mailchimp-welcome-on-confirm] failed:", err instanceof Error ? err.name : "unknown")
  }
}

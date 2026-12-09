import { createHash } from "node:crypto"
import { getMailchimpConfig } from "./mailchimp-config"
import { welcomesOnConfirm, type PendingWelcome } from "./mailchimp-webhook"
import { sendWelcomeEmail } from "./welcome-email"
import { clearPendingWelcome, pendingWelcomesFor } from "./firestore-welcome-pending"

/**
 * The brand-site welcome, sent when a double opt-in sign-up is confirmed (SP-7). Called by the Mailchimp webhook
 * (app/api/webhooks/mailchimp/route.ts) after it answers a `subscribe` event in the 434 Media audience.
 *
 * The event is only a prompt: the member is read back from Mailchimp, and a welcome goes out only when the member is
 * "subscribed" now (welcomesOnConfirm), for each brand site's sign-up tag it carries (confirmedWelcomeBrands) and each
 * pending-welcome row a 434media.com form left for the address (lib/firestore-welcome-pending.ts; review 2026-12-09,
 * M2). A row is cleared once its welcome is settled; one whose send failed stays. The send is sendWelcomeEmail, as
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
    const member = await res.json().catch(() => null)
    let pending: PendingWelcome[] = []
    try {
      pending = await pendingWelcomesFor(email)
    } catch (err) {
      // The rows stay; a later subscribe event for the address reads them again.
      console.error("[mailchimp-welcome-on-confirm] pending welcomes not read:", err instanceof Error ? err.name : "unknown")
    }
    for (const w of welcomesOnConfirm(member, pending)) {
      const outcome = await sendWelcomeEmail({ email, brand: w.brand, ...(w.signupSite ? { signupSite: w.signupSite } : {}) })
      console.log(`[mailchimp-welcome-on-confirm] ${w.brand} welcome: ${outcome}`)
      if (w.fromPending && outcome !== "failed") await clearPendingWelcome(w.brand, email)
    }
  } catch (err) {
    console.error("[mailchimp-welcome-on-confirm] failed:", err instanceof Error ? err.name : "unknown")
  }
}

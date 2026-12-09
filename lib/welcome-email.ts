import { getResend, RESEND_DOMAIN, assertVerifiedSender } from "./resend"
import { isSuppressed } from "./firestore-suppression"
import { claimSent, recordSent, releaseClaim } from "./broadcast-ledger"
import { claimThenSendWelcome } from "./welcome-claim"
import { unsubscribeUrl } from "./unsubscribe-token"
import { isEmailShape } from "./email-shape"
import { brandName, buildWelcomeEmail, type WelcomeBrand } from "./email-templates/welcome"

/**
 * Sends the sign-up welcome (SP-7). The one sender for every owned brand's sign-up form, so suppression, dedupe and
 * the unsubscribe link live in one place (.claude/skills/outbound-compliance). Its callers: the Mailchimp webhook once a
 * double opt-in is confirmed (lib/mailchimp-welcome-on-confirm.ts), for the 434media.com forms and the AMPD Project,
 * Salute to Troops and TXMX Boxing sites alike; and POST /api/public/welcome for a TXMX Boxing fan account.
 *
 * - Suppression: an address on `email_suppression` is never sent to.
 * - Dedupe: one welcome per brand per address, ever. The ledger campaign is `welcome:<brand>`; its row is claimed in a
 *   transaction before the send (lib/welcome-claim.ts; review 2026-12-09, M2), so a second sign-up, a retry, a replayed
 *   request or two requests at once send nothing more. A refused send gives the claim back.
 * - Unsubscribe: an HMAC-signed link in the body, and List-Unsubscribe / List-Unsubscribe-Post headers for one-click.
 *   The link is the 434media.com unsubscribe route, which suppresses the address and unsubscribes it in Mailchimp.
 * - Consent: only called once a double opt-in is confirmed: the member reads "subscribed" in Mailchimp
 *   (lib/mailchimp-welcome-on-confirm.ts), or, for a TXMX Boxing fan account (`txmxfan`), the account itself. A report
 *   download without the newsletter box ticked gets no welcome.
 *
 * Never throws: a failed welcome is logged and reported, and never fails the sign-up that triggered it.
 *
 * Kill switch: nothing is sent unless WELCOME_EMAIL_ENABLED is exactly "true". Unset, empty or any other value means
 * off, so the welcome is off by default and a deploy without the variable sends nothing. It is off while the postal
 * address in the template is out of date (founder, 2026-12-03). When off, the sign-up still succeeds and the outcome is
 * "disabled"; /api/public/welcome still answers 200, so the brand sites that call it behave the same either way.
 */

const REPLY_TO = "hello@434media.com"

function baseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || "https://www.434media.com"
}

export type WelcomeOutcome = "sent" | "suppressed" | "already_sent" | "invalid" | "failed" | "disabled"

/** True only when WELCOME_EMAIL_ENABLED is exactly "true". */
export function welcomeEmailEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WELCOME_EMAIL_ENABLED === "true"
}

export async function sendWelcomeEmail(opts: {
  email: string
  brand: WelcomeBrand
  signupSite?: string
}): Promise<WelcomeOutcome> {
  if (!welcomeEmailEnabled()) {
    console.info(`[welcome-email] ${opts.brand} welcome skipped: WELCOME_EMAIL_ENABLED is not "true"`)
    return "disabled"
  }
  const email = opts.email.toLowerCase().trim()
  if (!isEmailShape(email)) return "invalid"
  const campaign = `welcome:${opts.brand}`
  try {
    const unsub = unsubscribeUrl(baseUrl(), email)
    const { subject, html, text } = buildWelcomeEmail(opts.brand, unsub, opts.signupSite)
    const from = `${brandName(opts.brand)} <hello@${RESEND_DOMAIN}>`
    assertVerifiedSender(from)

    const outcome = await claimThenSendWelcome(campaign, email, {
      isSuppressed,
      claim: claimSent,
      release: releaseClaim,
      recordSent: (c, e, id) => recordSent(c, [e], id),
      send: async () => {
        const { data, error } = await getResend().emails.send({
          from,
          to: email,
          replyTo: REPLY_TO,
          subject,
          html,
          text,
          headers: {
            "List-Unsubscribe": `<${unsub}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
          tags: [
            { name: "category", value: "welcome" },
            { name: "brand", value: opts.brand },
          ],
        })
        if (error) console.error(`[welcome-email] Resend refused the ${opts.brand} welcome:`, error.name ?? "error")
        return { id: data?.id, error }
      },
    })
    return outcome
  } catch (err) {
    console.error(`[welcome-email] ${opts.brand} welcome failed:`, err instanceof Error ? err.message : "unknown")
    return "failed"
  }
}

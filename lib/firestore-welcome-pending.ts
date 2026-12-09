import { getDb } from "./firebase-admin"
import { pendingWelcomeId, type PendingWelcome } from "./mailchimp-webhook"
import type { WelcomeBrand } from "./email-templates/welcome"

/**
 * Welcomes waiting for a double opt-in to be confirmed (review 2026-12-09, M2; SP-7 "new sign-ups start pending").
 *
 * The 434media.com sign-up forms add the member to Mailchimp as "pending" and leave one row here,
 * `welcome_pending/<brand>__<email>`, instead of welcoming at once. When the person clicks Mailchimp's confirmation,
 * the webhook's subscribe event reaches lib/mailchimp-welcome-on-confirm.ts, which reads the member back, sends the
 * welcome only if it is "subscribed" now (welcomesOnConfirm), and clears the row. Nothing is ever sent from here.
 *
 * A second sign-up for the same brand rewrites the same row (doc id), so there is never more than one per brand and
 * address. No address appears in a log line.
 */
const COLLECTION = "welcome_pending"

/** Leaves the row. Never throws: a failed write is logged and the sign-up still succeeds (no welcome follows). */
export async function queueWelcomeOnConfirm(opts: { email: string; brand: WelcomeBrand; signupSite?: string }): Promise<void> {
  const email = opts.email.trim().toLowerCase()
  try {
    await getDb()
      .collection(COLLECTION)
      .doc(pendingWelcomeId(opts.brand, email))
      .set({ email, brand: opts.brand, ...(opts.signupSite ? { signupSite: opts.signupSite } : {}), created_at: new Date().toISOString() })
  } catch (err) {
    console.error(`[welcome-pending] ${opts.brand} row not written:`, err instanceof Error ? err.message : "unknown")
  }
}

/** The welcomes waiting for this address. Throws when the read fails. */
export async function pendingWelcomesFor(email: string): Promise<PendingWelcome[]> {
  const snap = await getDb().collection(COLLECTION).where("email", "==", email.trim().toLowerCase()).get()
  return snap.docs.map((d) => {
    const data = d.data()
    return { brand: String(data.brand ?? ""), ...(typeof data.signupSite === "string" ? { signupSite: data.signupSite } : {}) }
  })
}

export async function clearPendingWelcome(brand: WelcomeBrand, email: string): Promise<void> {
  await getDb().collection(COLLECTION).doc(pendingWelcomeId(brand, email)).delete()
}

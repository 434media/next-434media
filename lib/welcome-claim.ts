/**
 * One welcome per brand per address, claimed before the send (review 2026-12-09, M2; Security Log Entry 99, "one
 * welcome per brand per address"). Pure: the ledger, the suppression read and the sender are injected, so the test
 * runs it on an in-memory store (lib/__tests__/mailchimp-webhook.test.ts). lib/welcome-email.ts passes Firestore and
 * Resend.
 *
 * Order: suppression, then the claim (a transaction that creates the ledger row only if it is absent), then the send,
 * then the row gets the message id. Two requests at the same moment cannot both send: the second finds the row and is
 * "already_sent". A send the provider clearly refuses gives the claim back, so a later sign-up can try again. A send with
 * no clear answer, or a run that dies between the claim and the send, leaves the row: that address is never welcomed
 * rather than possibly welcomed twice.
 */
import { SendRefused } from "./send-refusal"

export type ClaimedWelcomeOutcome = "sent" | "suppressed" | "already_sent" | "failed"

export interface WelcomeClaimDeps {
  isSuppressed(email: string): Promise<boolean>
  /** True when this call created the ledger row; false when it was already there. */
  claim(campaign: string, email: string): Promise<boolean>
  release(campaign: string, email: string): Promise<void>
  /** Records the accepted message's id on the claimed row. */
  recordSent(campaign: string, email: string, messageId: string): Promise<void>
  /** Hands the welcome to the provider. Throws SendRefused (lib/send-refusal.ts) only when it was clearly not taken. */
  send(): Promise<{ id?: string }>
}

export async function claimThenSendWelcome(campaign: string, email: string, deps: WelcomeClaimDeps): Promise<ClaimedWelcomeOutcome> {
  if (await deps.isSuppressed(email)) return "suppressed"
  if (!(await deps.claim(campaign, email))) return "already_sent"
  let result: { id?: string }
  try {
    result = await deps.send()
  } catch (err) {
    if (!(err instanceof SendRefused)) throw err
    await deps.release(campaign, email)
    return "failed"
  }
  await deps.recordSent(campaign, email, result.id ?? "welcome")
  return "sent"
}

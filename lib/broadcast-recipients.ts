import { getEmailSignups } from "./firestore-email-signups"
import { getEventRegistrations } from "./firestore-event-registrations"
import { mailchimpIntentForEmailSignup, mailchimpIntentForEventRegistration } from "./mailchimp-intent"
import { getMailchimpSubscriberMap } from "./mailchimp-analytics"
import { getSuppressedEmails } from "./firestore-suppression"
import { listPartnerListMembers } from "./firestore-partner-list-members"
import { BROADCAST_AUDIENCES } from "./broadcast-audiences"
import { selectBroadcastRecipients, type BroadcastRecipient } from "./broadcast-recipients-plan"

export type { BroadcastRecipient } from "./broadcast-recipients-plan"

// Recipient builder for a branded broadcast (Phase 2).
//
// Reuses the auto-sync consent-intent logic to gather opted-in contacts, keeps
// only those matching the selected audiences, dedupes by email, then EXCLUDES
// anyone unsubscribed/cleaned in Mailchimp or on the suppression list — so a
// broadcast can never reach a non-consented or opted-out contact, and consent
// stays single-sourced in Mailchimp.
//
// Partner-list members are COLD by default: they're tagged `partner:<slug>` and
// only reach the matching stage if a BROADCAST_AUDIENCES selector exists for
// that partner (added only after the partner confirms opt-in), and only when
// the member carries a consent source a full admin recorded (review 2026-12-09,
// M3). The Mailchimp opt-out + suppression exclusions still apply to them, so an
// unsubscribe is always honored.
//
// Fails closed (review 2026-12-09): an unreadable suppression list, or a
// Mailchimp subscriber map that could not be read in full, throws, so the
// broadcast is refused rather than sent without its opt-out check.
//
// This file reads; the decision itself is selectBroadcastRecipients
// (lib/broadcast-recipients-plan.ts), pure, so the tests run the same one.

export interface BroadcastGatherResult {
  recipients: BroadcastRecipient[]
  stats: {
    consideredSignups: number
    consideredEvents: number
    /** Unique opted-in contacts matching the selected audiences (pre-exclusion). */
    matchedUnique: number
    excludedUnsubscribed: number
    excludedSuppressed: number
    /** Partner-list members left out because no consent source is recorded for them. */
    excludedNoConsent: number
    /** Sign-ups left out because they have not confirmed their double opt-in in Mailchimp (review 2026-12-09, M2). */
    excludedUnconfirmed: number
    finalCount: number
    /** Final recipient count per selected audience (overlaps counted in each). */
    perAudience: Record<string, number>
  }
}

export async function gatherBroadcastRecipients(
  selectedIds: string[],
): Promise<BroadcastGatherResult> {
  const selectors = BROADCAST_AUDIENCES.filter((a) => selectedIds.includes(a.id))

  const [signups, regs, members, mcMap, suppressed] = await Promise.all([
    getEmailSignups(),
    getEventRegistrations(),
    listPartnerListMembers({}),
    getMailchimpSubscriberMap(),
    getSuppressedEmails(),
  ])

  const picked = selectBroadcastRecipients(selectors, {
    intents: [...signups.map(mailchimpIntentForEmailSignup), ...regs.map(mailchimpIntentForEventRegistration)],
    members,
    mcMap,
    suppressed,
  })

  return {
    recipients: picked.recipients,
    stats: {
      consideredSignups: signups.length,
      consideredEvents: regs.length,
      matchedUnique: picked.matchedUnique,
      excludedUnsubscribed: picked.excludedUnsubscribed,
      excludedSuppressed: picked.excludedSuppressed,
      excludedNoConsent: picked.excludedNoConsent,
      excludedUnconfirmed: picked.excludedUnconfirmed,
      finalCount: picked.recipients.length,
      perAudience: picked.perAudience,
    },
  }
}

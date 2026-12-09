import { getEmailSignups } from "./firestore-email-signups"
import { getEventRegistrations } from "./firestore-event-registrations"
import { mailchimpIntentForEmailSignup, mailchimpIntentForEventRegistration } from "./mailchimp-intent"
import { getMailchimpSubscriberMap } from "./mailchimp-analytics"
import { getSuppressedEmails } from "./firestore-suppression"
import { listPartnerListMembers } from "./firestore-partner-list-members"
import { BROADCAST_AUDIENCES } from "./broadcast-audiences"
import { doubleOptInConfirmed, mailchimpConfirmed, mailchimpOptOuts, partnerMemberIntents } from "./broadcast-recipients-plan"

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

export interface BroadcastRecipient {
  email: string
  firstName?: string
  /** Which selected audience ids this recipient matched. */
  audiences: string[]
}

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

  // Partner members → intents tagged `partner:<slug>`, only those with a recorded consent source. Cold by default: an
  // intent only survives audience matching if a selector exists for its partner (gated above).
  const partner = partnerMemberIntents(members)

  const intents = [
    ...signups.map(mailchimpIntentForEmailSignup),
    ...regs.map(mailchimpIntentForEventRegistration),
    ...partner.intents,
  ].filter((i) => i.include && i.email)

  // Mailchimp opt-outs (unsubscribed / cleaned) — honored as the consent ledger. Throws on an incomplete map.
  const optedOut = mailchimpOptOuts(mcMap)
  // Double opt-in: a sign-up-only contact must read "subscribed" in Mailchimp (review 2026-12-09, M2).
  const confirmed = mailchimpConfirmed(mcMap)
  const statuses = new Map<string, Array<"subscribed" | "pending">>()

  // Match to selected audiences + dedupe by email (merge audiences, keep name).
  const merged = new Map<string, BroadcastRecipient>()
  for (const i of intents) {
    const matchedAudiences = selectors.filter((s) => s.match(i.tags)).map((s) => s.id)
    if (matchedAudiences.length === 0) continue
    statuses.set(i.email, [...(statuses.get(i.email) ?? []), i.status])
    const cur = merged.get(i.email)
    if (cur) {
      for (const a of matchedAudiences) if (!cur.audiences.includes(a)) cur.audiences.push(a)
      cur.firstName ??= i.firstName
    } else {
      merged.set(i.email, { email: i.email, firstName: i.firstName, audiences: [...matchedAudiences] })
    }
  }

  let excludedUnsubscribed = 0
  let excludedSuppressed = 0
  let excludedUnconfirmed = 0
  const recipients: BroadcastRecipient[] = []
  for (const r of merged.values()) {
    if (optedOut.has(r.email)) {
      excludedUnsubscribed++
      continue
    }
    if (suppressed.has(r.email)) {
      excludedSuppressed++
      continue
    }
    if (!doubleOptInConfirmed(statuses.get(r.email) ?? [], r.email, confirmed)) {
      excludedUnconfirmed++
      continue
    }
    recipients.push(r)
  }

  const perAudience: Record<string, number> = {}
  for (const r of recipients) for (const a of r.audiences) perAudience[a] = (perAudience[a] ?? 0) + 1

  return {
    recipients,
    stats: {
      consideredSignups: signups.length,
      consideredEvents: regs.length,
      matchedUnique: merged.size,
      excludedUnsubscribed,
      excludedSuppressed,
      excludedNoConsent: partner.withoutConsent,
      excludedUnconfirmed,
      finalCount: recipients.length,
      perAudience,
    },
  }
}

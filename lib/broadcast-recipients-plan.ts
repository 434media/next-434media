/**
 * The pure half of the broadcast recipient builder (lib/broadcast-recipients.ts). No Firestore, no Mailchimp, so the
 * tests run it directly (lib/__tests__/broadcast-recipients.test.ts).
 *
 * - Mailchimp opt-outs (review 2026-12-09, the broadcast fail-open): an unreadable or incomplete subscriber map throws,
 *   so a broadcast is refused rather than sent without its unsubscribed and cleaned check.
 * - Double opt-in (review 2026-12-09, M2; SP-7): a contact whose only consent is a newsletter sign-up ("pending"
 *   intent) is a recipient only once Mailchimp reads them "subscribed", i.e. they confirmed. Not in Mailchimp, pending,
 *   transactional or archived: not a recipient.
 * - Partner members (review 2026-12-09, M3; outbound-compliance §5, "Only send to contacts whose capture path implied
 *   consent"): a partner-list member reaches a broadcast only with a recorded consent source, which only a full admin
 *   can set (app/api/admin/audiences/partner-list-members POST). A member without one is never a recipient.
 */
import type { MailchimpIntent } from "./mailchimp-intent"
import type { PartnerListMember } from "./firestore-partner-list-members"

/** The parts of the Mailchimp subscriber map the opt-out check reads (lib/mailchimp-analytics.ts). */
export interface SubscriberMapForOptOuts {
  byEmail: Record<string, { memberships?: Array<{ status?: string }> }>
  failedAudiences?: string[]
}

/**
 * The lowercased addresses unsubscribed or cleaned in any audience. Throws when the map is missing, or when any
 * audience could not be read in full (`failedAudiences`, missing or not empty): the check fails closed.
 */
export function mailchimpOptOuts(map: SubscriberMapForOptOuts | null | undefined): Set<string> {
  if (!map || !map.byEmail || typeof map.byEmail !== "object") throw new Error("the Mailchimp subscriber map could not be read")
  if (!Array.isArray(map.failedAudiences)) throw new Error("the Mailchimp subscriber map does not say whether every audience was read")
  if (map.failedAudiences.length) throw new Error(`Mailchimp audience(s) not read in full: ${map.failedAudiences.join(", ")}`)
  const optedOut = new Set<string>()
  for (const [email, entry] of Object.entries(map.byEmail)) {
    const memberships = entry?.memberships ?? []
    if (memberships.some((m) => m.status === "unsubscribed" || m.status === "cleaned")) optedOut.add(email.toLowerCase())
  }
  return optedOut
}

/**
 * The lowercased addresses Mailchimp reads "subscribed" in some audience: the confirmed double opt-ins. Read from the
 * same map as mailchimpOptOuts, which throws first when it is incomplete.
 */
export function mailchimpConfirmed(map: SubscriberMapForOptOuts): Set<string> {
  const confirmed = new Set<string>()
  for (const [email, entry] of Object.entries(map.byEmail)) {
    if ((entry?.memberships ?? []).some((m) => m.status === "subscribed")) confirmed.add(email.toLowerCase())
  }
  return confirmed
}

/**
 * Whether a merged contact may be sent a broadcast as far as double opt-in goes: yes when any of its records carries
 * consent given here ("subscribed" intent); otherwise only when Mailchimp reads it "subscribed".
 */
export function doubleOptInConfirmed(statuses: ReadonlyArray<"subscribed" | "pending">, email: string, confirmed: ReadonlySet<string>): boolean {
  if (statuses.includes("subscribed")) return true
  return confirmed.has(email.toLowerCase())
}

/**
 * Partner-list members as broadcast intents, tagged `partner:<slug>`. Only a member with a recorded consent source is
 * included; the rest are left out (counted by the caller as `excludedNoConsent`).
 */
export function partnerMemberIntents(members: PartnerListMember[]): { intents: MailchimpIntent[]; withoutConsent: number } {
  const intents: MailchimpIntent[] = []
  let withoutConsent = 0
  for (const m of members) {
    if (!m.email) continue
    if (!m.consentSource || !m.consentSource.trim()) {
      withoutConsent++
      continue
    }
    intents.push({
      include: true,
      email: m.email.toLowerCase().trim(),
      status: "subscribed",
      tags: [`partner:${m.partnerSlug}`],
      firstName: m.firstName || undefined,
      reason: `partner list member (${m.partnerName || m.partnerSlug}); consent: ${m.consentSource.trim()}`,
    })
  }
  return { intents, withoutConsent }
}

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
 *
 * selectBroadcastRecipients is the whole decision, from records already read: lib/broadcast-recipients.ts reads, then
 * calls it, so a test runs the same matching and exclusions a real broadcast does (TSK-77).
 */
import type { MailchimpIntent } from "./mailchimp-intent"
import type { PartnerListMember } from "./firestore-partner-list-members"
import type { AudienceSelector } from "./broadcast-audiences"

export interface BroadcastRecipient {
  email: string
  firstName?: string
  /** Which selected audience ids this recipient matched. */
  audiences: string[]
}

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

/** What the recipient builder reads, already fetched (lib/broadcast-recipients.ts). */
export interface BroadcastRecipientSources {
  /** Sign-up and event-registration consent intents (lib/mailchimp-intent.ts), in that order. */
  intents: MailchimpIntent[]
  members: PartnerListMember[]
  /** Thrown on when missing or incomplete (mailchimpOptOuts). */
  mcMap: SubscriberMapForOptOuts | null | undefined
  suppressed: ReadonlySet<string>
}

export interface BroadcastSelection {
  recipients: BroadcastRecipient[]
  /** Unique opted-in contacts matching the selected audiences (pre-exclusion). */
  matchedUnique: number
  excludedUnsubscribed: number
  excludedSuppressed: number
  excludedNoConsent: number
  excludedUnconfirmed: number
  /** Final recipient count per selected audience (overlaps counted in each). */
  perAudience: Record<string, number>
}

/**
 * Who a broadcast to the selected audiences reaches: keep the opted-in intents (partner members only with a consent
 * source) that match a selector, dedupe by email, then exclude anyone unsubscribed or cleaned in Mailchimp, anyone
 * suppressed, and any sign-up-only contact who has not confirmed the double opt-in. Throws on an incomplete map.
 */
export function selectBroadcastRecipients(selectors: AudienceSelector[], src: BroadcastRecipientSources): BroadcastSelection {
  // Partner members → intents tagged `partner:<slug>`, only those with a recorded consent source. Cold by default: an
  // intent only survives audience matching if a selector exists for its partner.
  const partner = partnerMemberIntents(src.members)

  const intents = [...src.intents, ...partner.intents].filter((i) => i.include && i.email)

  // Mailchimp opt-outs (unsubscribed / cleaned) — honored as the consent ledger. Throws on an incomplete map.
  const optedOut = mailchimpOptOuts(src.mcMap)
  // Double opt-in: a sign-up-only contact must read "subscribed" in Mailchimp (review 2026-12-09, M2).
  const confirmed = mailchimpConfirmed(src.mcMap as SubscriberMapForOptOuts)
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
    if (src.suppressed.has(r.email)) {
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
    matchedUnique: merged.size,
    excludedUnsubscribed,
    excludedSuppressed,
    excludedNoConsent: partner.withoutConsent,
    excludedUnconfirmed,
    perAudience,
  }
}

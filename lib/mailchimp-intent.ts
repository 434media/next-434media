import { tagsForSource, type Brand } from "./mailchimp-tags"
import { mailchimpTagsFromInternal } from "./tag-taxonomy"
import type { FirestoreEmailSignup } from "./firestore-email-signups"
import type { EventRegistration } from "./firestore-event-registrations"

// Phase 2 of the alignment plan — the consent policy, in one place.
//
// `mailchimpIntentFor*` decides whether a Firestore audience record should be
// auto-synced to Mailchimp, and as what. The rule is consent, never tagging
// (tags are deterministic). Non-consented records return include:false and are
// NEVER pushed — not even as transactional — so the gray zone can't regrow.
//
// Status (review 2026-12-09, M2; SP-7 "new sign-ups start pending"): a newsletter
// sign-up is "pending", a double opt-in. The hourly push creates a new member as
// pending, so Mailchimp sends its confirmation and the member becomes subscribed
// only when the person confirms; a broadcast reaches a pending-only contact only
// once Mailchimp reads them "subscribed" (lib/broadcast-recipients-plan.ts). An
// event registrant's explicit "keep me updated" opt-in stays "subscribed", as
// before. Skip is expressed via include:false.

export interface MailchimpIntent {
  include: boolean
  email: string
  /** "pending": consent waits for Mailchimp's confirmation (double opt-in). "subscribed": consent given here. */
  status: "subscribed" | "pending"
  tags: string[]
  firstName?: string
  lastName?: string
  /** When this record's consent was given (signup or registration time), ISO; blank when unknown. */
  consentAt?: string
  /** Human-readable why — surfaced in the dry-run report for transparency. */
  reason: string
}

function skip(email: string, reason: string): MailchimpIntent {
  return { include: false, email, status: "subscribed", tags: [], reason }
}

// email_signups `source` (lowercased) → canonical brand. Unknown sources fall
// back to the parent 434media brand. VemosVamos sign-ups store "VemosVamos" in
// both stores (the public route, and the vemosvamos named DB's
// newsletter_signups normalized at read time; founder, 2026-12-09). DigitalCanvas (The Feed's form), AMPD, Salute and
// MilCity are the values app/api/public/email-signup accepts (founder, 2026-12-21, TSK-148).
const SIGNUP_SOURCE_TO_BRAND: Record<string, Brand> = {
  "434media": "434media",
  sdoh: "sdoh",
  txmx: "txmx",
  aim: "aim",
  vemosvamos: "vemosvamos",
  digitalcanvas: "digitalcanvas",
  ampd: "ampd",
  salute: "salute",
  milcity: "milcity",
}

/**
 * Newsletter/email signups. Presence is opt-in, EXCEPT the SDOH Impact Report
 * lead magnet: a download only carries newsletter consent when the visitor also
 * ticked the box — a decision the capture route already made and pushed inline.
 * The Firestore record doesn't persist that flag, so the engine conservatively
 * skips this source and lets inline push own it.
 */
export function mailchimpIntentForEmailSignup(s: FirestoreEmailSignup): MailchimpIntent {
  const email = (s.email || "").toLowerCase().trim()
  if (!email) return skip(email, "no email")

  const src = (s.source || "").toLowerCase()
  if (src.includes("impact-report")) {
    return skip(email, "lead-magnet download (consent owned by inline push)")
  }

  const brand = SIGNUP_SOURCE_TO_BRAND[src] ?? "434media"
  return {
    include: true,
    email,
    status: "pending",
    tags: tagsForSource("email_signups", { brand }),
    consentAt: s.created_at || undefined,
    reason: `newsletter signup (${s.source || "unknown"})`,
  }
}

/**
 * Event registrations. Registering for an event is NOT marketing consent — only
 * the explicit "keep me updated" opt-in (`subscribeToFeed` / the underlying
 * optInForUpdates) is. Tags come from the internal→canonical lean bridge.
 */
export function mailchimpIntentForEventRegistration(r: EventRegistration): MailchimpIntent {
  const email = (r.email || "").toLowerCase().trim()
  if (!email) return skip(email, "no email")
  if (!r.subscribeToFeed) return skip(email, "event registrant did not opt in")

  return {
    include: true,
    email,
    status: "subscribed",
    tags: mailchimpTagsFromInternal(r.tags),
    firstName: r.firstName || undefined,
    lastName: r.lastName || undefined,
    consentAt: r.registeredAt || undefined,
    reason: `event registrant opted in (${r.eventName || r.event})`,
  }
}

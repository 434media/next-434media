/**
 * Recording one consent source on a partner's whole member roster in a single reviewed run (To do TSK-77): the rules
 * of the Alamo Angels backfill, done once on 2026-12-10. Its script here was never the one that ran, and is gone
 * (TSK-97); lib/__tests__/broadcast-partner-consent.test.ts runs these rules through the live broadcast decision.
 *
 * Since review 2026-12-09 (M3) a partner-list member reaches a broadcast only with a recorded `consentSource`
 * (lib/broadcast-recipients-plan.ts partnerMemberIntents). Alamo Angels members are paying members under a membership
 * agreement that covers 434's email (founder, 2026-12-09), so each gets that reason, written to the same fields the
 * full-admin POST writes (lib/firestore-partner-list-members.ts): consentSource, consentBy, consentAt.
 *
 * The plan never records consent for an address Mailchimp reads unsubscribed or cleaned, or one on the suppression
 * list: those are left as they are. It never overwrites a consent source already recorded, so a second run changes
 * nothing. The broadcast still applies its own opt-out and suppression checks on every send, so an unsubscribe after
 * the backfill wins too.
 */
import type { PartnerListMember } from "./firestore-partner-list-members"

/** The one partner and reason this backfill records (founder-approved wording, 2026-12-09). */
export const ALAMO_ANGELS_CONSENT = {
  partnerSlug: "alamo-angels",
  consentSource: "Alamo Angels paying member (membership agreement)",
} as const

export type ConsentBackfillAction =
  /** Gets the consent source. */
  | "record"
  /** Already carries exactly this consent source. */
  | "already-recorded"
  /** Carries a different consent source a full admin recorded; left as it is. */
  | "other-source-kept"
  /** Unsubscribed or cleaned in Mailchimp; left without consent. */
  | "skip-mailchimp-opt-out"
  /** On the suppression list (unsubscribe link, bounce, complaint); left without consent. */
  | "skip-suppressed"
  | "skip-no-email"
  | "skip-other-partner"

export interface ConsentBackfillRow {
  id: string
  action: ConsentBackfillAction
}

export interface ConsentBackfillOptions {
  partnerSlug: string
  consentSource: string
  /** Lowercased addresses unsubscribed or cleaned in Mailchimp (mailchimpOptOuts, which throws on an incomplete map). */
  optedOut: ReadonlySet<string>
  /** Lowercased suppressed addresses (getSuppressedEmails). */
  suppressed: ReadonlySet<string>
}

/** Whether a stored consent source counts as recorded: the reader's rule (partnerMemberIntents), a non-blank string. */
export function hasConsentSource(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== ""
}

/** What the backfill does to each member, in the order given. */
export function planConsentBackfill(members: PartnerListMember[], opts: ConsentBackfillOptions): ConsentBackfillRow[] {
  return members.map((m) => ({ id: m.id ?? "", action: actionFor(m, opts) }))
}

function actionFor(m: PartnerListMember, opts: ConsentBackfillOptions): ConsentBackfillAction {
  if (m.partnerSlug !== opts.partnerSlug) return "skip-other-partner"
  const email = (m.email ?? "").toLowerCase().trim()
  if (!email) return "skip-no-email"
  if (hasConsentSource(m.consentSource)) {
    return m.consentSource!.trim() === opts.consentSource ? "already-recorded" : "other-source-kept"
  }
  if (opts.optedOut.has(email)) return "skip-mailchimp-opt-out"
  if (opts.suppressed.has(email)) return "skip-suppressed"
  return "record"
}

/** How many rows take each action. */
export function countActions(rows: ConsentBackfillRow[]): Record<ConsentBackfillAction, number> {
  const counts: Record<ConsentBackfillAction, number> = {
    record: 0,
    "already-recorded": 0,
    "other-source-kept": 0,
    "skip-mailchimp-opt-out": 0,
    "skip-suppressed": 0,
    "skip-no-email": 0,
    "skip-other-partner": 0,
  }
  for (const r of rows) counts[r.action]++
  return counts
}

/**
 * The fields written on a member that takes the backfill: who (the full admin running the reviewed change) and when,
 * in the shape the full-admin POST writes. `actor` must be an address; the caller checks it is a full admin first.
 */
export function consentBackfillPatch(consentSource: string, actor: string, at: string): Pick<PartnerListMember, "consentSource" | "consentBy" | "consentAt" | "updatedAt"> {
  const by = actor.trim().toLowerCase()
  if (!by.includes("@")) throw new Error("the actor must be the full admin's email address")
  if (!consentSource.trim()) throw new Error("the consent source must not be blank")
  return { consentSource: consentSource.trim().slice(0, 300), consentBy: by, consentAt: at, updatedAt: at }
}

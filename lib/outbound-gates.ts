/**
 * Gates every outbound send to a lead or a list passes, apart from the agent's own approved sends
 * (lib/agent/send-email.ts), which read the kill switch through their path flags.
 *
 * - Stop all (V1 item 4: "The flag is checked immediately before every send"; "covers every send path: outreach,
 *   sequences, intake replies"). The 1:1 outreach, the sequence engine (enrolment's step 1 and the weekday cron) and
 *   broadcasts call `assertSendsRunning` immediately before handing a message to Resend. A stop refuses the send. These
 *   are signed-in or operator sends, so they follow the stop alone, not the agent's per-path `sends` flags. The
 *   contact-form reply is outside this gate on purpose: it is approved for use while Stop all is on.
 * - Consent for an unattended step (outbound-compliance §2): a suppression or Mailchimp read that fails holds the step
 *   until the next run. It never sends on an unread answer.
 * - Consent for a 1:1 outreach a rep sends now (review 2026-12-09, M1; outreachConsentDecision): a read that fails
 *   refuses, a hard bounce or a complaint refuses with no override, and only a marketing opt-out may be overridden.
 * - The Lookup wall (TSK-117; lookupWall): no 1:1 outreach and no sequence step goes to a person in the Lookup. No
 *   override. A read that fails refuses the 1:1 send and holds the step. Suppression and consent are unchanged by it:
 *   the wall is checked as well as them, never instead of them.
 *
 * Pure apart from the default readers, which are injectable.
 */
import { readAgentControls, type AgentControls } from "./agent/controls"
import { isInLookup } from "./core-model/lookup-mark"

/** Thrown when Stop all is on at the moment of a send. Nothing was sent. */
export class SendsStoppedError extends Error {
  readonly code = "sends_stopped"
  constructor() {
    super("Not sent: Stop all is on. Sending resumes when the founder turns it off.")
    this.name = "SendsStoppedError"
  }
}

export function isSendsStopped(err: unknown): err is SendsStoppedError {
  return err instanceof SendsStoppedError || (err as { code?: string } | null)?.code === "sends_stopped"
}

/**
 * Reads the kill switch now, uncached, and throws `SendsStoppedError` if it is stopped. An unreadable switch, and any
 * environment but Production, read as stopped (lib/agent/controls.ts), so a preview never sends.
 */
export async function assertSendsRunning(read: () => Promise<AgentControls> = () => readAgentControls()): Promise<void> {
  const c = await read()
  if (c.stopped) throw new SendsStoppedError()
}

/**
 * The switch for an operator's command-line send (scripts/send-broadcast.ts). The script runs on a laptop, where
 * VERCEL_ENV is not "production", yet sends for real, so it reads the stored production document directly. Without
 * production credentials the read fails, and a failed read is stopped.
 */
export function readStoredAgentControls(): Promise<AgentControls> {
  return readAgentControls(undefined, { VERCEL_ENV: "production" })
}

export type ConsentDecision =
  | { kind: "send" }
  | { kind: "stop"; reason: "opted_out" }
  /** The answer could not be read. Send nothing now; the step stays due and the next run asks again. */
  | { kind: "hold"; why: string }

export interface ConsentReaders {
  isSuppressed: (email: string) => Promise<boolean>
  /** The address's Mailchimp statuses. `lookupFailed` is true when any audience could not be read. */
  mailchimp: (email: string) => Promise<{ statuses: string[]; lookupFailed?: boolean }>
}

/**
 * Consent for an unattended step. Opted out, suppressed or hard-bounced (cleaned) stops the sequence. A read that throws,
 * or a Mailchimp audience that could not be read, holds the step: fail closed.
 */
export async function consentDecision(email: string, read: ConsentReaders): Promise<ConsentDecision> {
  let suppressed: boolean
  let mc: { statuses: string[]; lookupFailed?: boolean }
  try {
    ;[suppressed, mc] = await Promise.all([read.isSuppressed(email), read.mailchimp(email)])
  } catch (err) {
    return { kind: "hold", why: `consent lookup failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (mc.statuses.includes("cleaned") || mc.statuses.includes("unsubscribed") || suppressed) return { kind: "stop", reason: "opted_out" }
  if (mc.lookupFailed) return { kind: "hold", why: "a Mailchimp audience could not be read" }
  return { kind: "send" }
}

/**
 * Suppression reasons that are never overridden: the address hard-bounced (Mailchimp cleaned it, or Resend reported a
 * permanent bounce) or its owner reported spam. The values are the reasons lib/mailchimp-webhook.ts and
 * lib/resend-suppression.ts write.
 */
export const HARD_SUPPRESSIONS: readonly string[] = ["mailchimp-cleaned", "resend-bounce", "resend-complaint"]

export type OutreachConsent =
  | { kind: "send"; overridden: boolean }
  | { kind: "refuse"; code: "consent_unreadable" | "hard_bounce" | "opted_out"; canOverride: boolean; why: string }

export interface OutreachConsentReaders {
  /** The suppression's reason, or null when the address is not suppressed (lib/firestore-suppression.ts). */
  suppressionReason: (email: string) => Promise<string | null>
  /** The address's Mailchimp statuses. `lookupFailed` is true when any audience could not be read. */
  mailchimp: (email: string) => Promise<{ statuses: string[]; lookupFailed?: boolean }>
}

/**
 * Consent for a 1:1 outreach send (review 2026-12-09, M1; outbound-compliance §2). Fails closed:
 * - a read that throws, or a Mailchimp audience that could not be read: refused, `consent_unreadable`, no override;
 * - cleaned in Mailchimp, or a hard suppression (HARD_SUPPRESSIONS): refused, `hard_bounce`, no override;
 * - unsubscribed in Mailchimp, or any other suppression: refused, `opted_out`, unless the rep overrides it deliberately;
 * - otherwise sent.
 */
export async function outreachConsentDecision(email: string, read: OutreachConsentReaders, override: boolean): Promise<OutreachConsent> {
  let reason: string | null
  let mc: { statuses: string[]; lookupFailed?: boolean }
  try {
    ;[reason, mc] = await Promise.all([read.suppressionReason(email), read.mailchimp(email)])
  } catch (err) {
    return { kind: "refuse", code: "consent_unreadable", canOverride: false, why: `consent lookup failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  const statuses = Array.isArray(mc?.statuses) ? mc.statuses : []
  if (statuses.includes("cleaned") || (reason !== null && HARD_SUPPRESSIONS.includes(reason))) {
    return { kind: "refuse", code: "hard_bounce", canOverride: false, why: reason && HARD_SUPPRESSIONS.includes(reason) ? `suppressed: ${reason}` : "cleaned in Mailchimp" }
  }
  if (!mc || mc.lookupFailed) return { kind: "refuse", code: "consent_unreadable", canOverride: false, why: "a Mailchimp audience could not be read" }
  const optedOut = reason !== null || statuses.includes("unsubscribed")
  if (optedOut && !override) return { kind: "refuse", code: "opted_out", canOverride: true, why: reason ? `suppressed: ${reason}` : "unsubscribed in Mailchimp" }
  return { kind: "send", overridden: optedOut }
}

export type LookupWallDecision =
  | { kind: "send" }
  /** The address belongs to a person in the Lookup. Never overridden: restore them first. */
  | { kind: "refuse"; code: "in_lookup"; why: string }
  /** The address belongs to a personal contact. Never overridden, and the refusal does not say whose. */
  | { kind: "refuse"; code: "personal_contact"; why: string }
  /** The answer could not be read. A 1:1 send is refused; a sequence step waits for the next run. */
  | { kind: "hold"; code: "lookup_unreadable"; why: string }

export interface LookupWallReaders {
  /** The stored Person who holds this address, or null (lib/firestore-people.ts findPersonByEmail). */
  personByEmail: (email: string) => Promise<{ archived?: unknown; relationship?: unknown } | null>
}

/** The live reader: the email claim, then the Person. Loaded on use, so this module stays free of Firestore. */
export const liveLookupWallReaders: LookupWallReaders = {
  personByEmail: async (email) => (await import("./firestore-people")).findPersonByEmail(email),
}

/**
 * The Lookup wall (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The Lookup"): the Lookup is never a
 * source for outreach. Checked before every 1:1 outreach send, at sequence enrolment and before every sequence step.
 * Fails closed: an address that cannot be read is never treated as clear.
 */
export async function lookupWall(email: string, read: LookupWallReaders = liveLookupWallReaders): Promise<LookupWallDecision> {
  if (!email) return { kind: "send" }
  let person: { archived?: unknown; relationship?: unknown } | null
  try {
    person = await read.personByEmail(email)
  } catch (err) {
    return { kind: "hold", code: "lookup_unreadable", why: `Removed list check failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (person && isInLookup(person)) {
    return { kind: "refuse", code: "in_lookup", why: "this person is in the Removed list; restore them to the CRM before writing to them" }
  }
  // "Never in a sequence, broadcast or any outbound path" (lib/core-model/consent.ts canEmail): only the founder writes
  // to a personal contact, one to one, from his own mail.
  if (person?.relationship === "personal") {
    return { kind: "refuse", code: "personal_contact", why: "this address is kept out of outreach; ask the founder" }
  }
  return { kind: "send" }
}

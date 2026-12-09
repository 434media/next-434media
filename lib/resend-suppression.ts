/**
 * Which addresses a Resend webhook event adds to the suppression list (outbound-compliance §2: "Bounces and complaints
 * add to suppression — treat it as permanent").
 *
 * - `email.complained`: every recipient. A spam complaint is an opt-out.
 * - `email.bounced`: every recipient, unless Resend marks the bounce `Transient` (a full mailbox, a greylist). A
 *   permanent bounce, or one whose type is missing or unreadable, is suppressed: fail closed.
 *
 * Pure. The webhook (app/api/webhooks/resend/route.ts) writes the result with `addSuppressions`, which leaves an existing
 * record as it is.
 */

export interface ResendWebhookEvent {
  type: string
  data?: { to?: unknown; bounce?: { type?: unknown } | null; [k: string]: unknown }
}

export const RESEND_SUPPRESSION_REASONS = {
  "email.complained": "resend-complaint",
  "email.bounced": "resend-bounce",
} as const

export function resendEventSuppressions(event: ResendWebhookEvent): { emails: string[]; reason: string } | null {
  if (event.type !== "email.complained" && event.type !== "email.bounced") return null
  if (event.type === "email.bounced") {
    const kind = event.data?.bounce?.type
    if (typeof kind === "string" && kind.toLowerCase() === "transient") return null
  }
  const raw = event.data?.to
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []
  const emails = [...new Set(list.filter((e): e is string => typeof e === "string").map(addressOf).filter(Boolean))]
  if (!emails.length) return null
  return { emails, reason: RESEND_SUPPRESSION_REASONS[event.type] }
}

/** `Ana <ana@example.com>` → `ana@example.com`; a bare address is lowercased and trimmed. */
function addressOf(value: string): string {
  const m = value.match(/<([^<>\s]+@[^<>\s]+)>/)
  const e = (m ? m[1] : value).trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+$/.test(e) ? e : ""
}

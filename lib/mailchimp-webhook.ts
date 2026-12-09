// What a Mailchimp webhook event does to the CRM (founder, 2026-11-21: "approve the webhook"). Pure: no request,
// no Firestore. app/api/webhooks/mailchimp/route.ts does the I/O.
//
// An opt-out recorded in Mailchimp becomes a suppression (`email_suppression`, lib/firestore-suppression.ts) the
// moment it happens, so the hourly push (lib/mailchimp-autosync.ts) skips the address instead of retrying it on the
// daily full pass, and no other surface emails it. This module only ever adds a suppression. Nothing here clears
// one or subscribes anyone: a `subscribe` event goes on to capture a lead, as it did before, and never touches
// suppression.
//
// Mailchimp posts application/x-www-form-urlencoded with bracketed keys:
//   type=unsubscribe   data[email]=…  data[list_id]=…  data[reason]=manual|abuse
//   type=cleaned       data[email]=…  data[list_id]=…  data[reason]=hard|abuse
//   type=upemail       data[old_email]=…  data[new_email]=…  data[list_id]=…
//   type=profile       data[email]=…  data[merges][…]=…
//   type=subscribe     data[email]=…  data[merges][FNAME]=…  data[list_id]=…
//
// A `subscribe` event is also when a brand site's double opt-in completes (SP-7): the AMPD Project and Salute to Troops
// forms add members as "pending", and Mailchimp fires `subscribe` when the person clicks its confirmation email. That
// is the only point their welcome is sent (welcomeOnConfirmEmail, confirmedWelcomeBrands; the I/O is
// lib/mailchimp-welcome-on-confirm.ts). Nothing is sent while a member is pending.
//
// The 434media.com forms (newsletter, SDOH, The Feed, TXMX, the SDOH report's newsletter box) also add members as
// "pending" (review 2026-12-09, M2) and leave a pending-welcome row (lib/firestore-welcome-pending.ts) instead of
// welcoming at once. The same confirmation sends their welcome (welcomesOnConfirm).

import { isWelcomeBrand, type WelcomeBrand } from "./email-templates/welcome"

/** `email_suppression` reasons this webhook writes. An existing record keeps its own reason (addSuppressions). */
export const WEBHOOK_SUPPRESSION_REASONS = {
  unsubscribe: "mailchimp-unsubscribe",
  cleaned: "mailchimp-cleaned",
  upemail: "mailchimp-email-changed",
} as const

export type WebhookAction =
  | { kind: "suppress"; email: string; reason: (typeof WEBHOOK_SUPPRESSION_REASONS)[keyof typeof WEBHOOK_SUPPRESSION_REASONS] }
  | { kind: "subscribe" }
  | { kind: "ignore"; why: string }

/**
 * A lowercased, trimmed address, or undefined when the value is not one: at most 254 characters, no whitespace, one
 * "@" with text before it, and a dot inside the part after it. Checked without a backtracking regular expression, since
 * the value comes from the request (CodeQL js/polynomial-redos).
 */
export function webhookEmail(v: string | undefined): string | undefined {
  const e = (v ?? "").trim().toLowerCase()
  if (!e || e.length > 254 || /\s/.test(e)) return undefined
  const at = e.indexOf("@")
  if (at < 1 || at !== e.lastIndexOf("@")) return undefined
  const domain = e.slice(at + 1)
  const dot = domain.indexOf(".")
  return dot > 0 && !domain.endsWith(".") ? e : undefined
}

/**
 * The action for one event. `fields` are the form fields as Mailchimp sent them; `audienceId` is the one live
 * audience (getDefaultAudienceId). An opt-out from any other audience, or with no audience configured, is ignored:
 * the push writes only to that audience.
 *
 * - `unsubscribe`, `cleaned` (a hard bounce or an abuse report): the address is suppressed.
 * - `upemail`: the old address is suppressed. The person moved to the new one in Mailchimp, so pushing the old one
 *   would add it back as a new subscriber. The new address is left to the push like any other.
 * - `profile`: ignored. A changed name or merge field is not an opt-out, and suppressing on it would stop email to
 *   people who are still subscribed.
 * - `subscribe`: handed back to the route's existing lead capture. It never clears a suppression.
 * - anything else (`campaign`, unknown): ignored.
 */
export function mailchimpWebhookAction(fields: Record<string, string | undefined>, audienceId: string | undefined): WebhookAction {
  const type = (fields.type ?? "").trim()
  if (type === "subscribe") return { kind: "subscribe" }
  if (type !== "unsubscribe" && type !== "cleaned" && type !== "upemail") return { kind: "ignore", why: `type ${type || "(none)"}` }

  const listId = (fields["data[list_id]"] ?? "").trim()
  if (!audienceId) return { kind: "ignore", why: "no audience configured" }
  if (listId !== audienceId) return { kind: "ignore", why: "another audience" }

  const email = webhookEmail(type === "upemail" ? fields["data[old_email]"] : fields["data[email]"])
  if (!email) return { kind: "ignore", why: "no address" }
  return { kind: "suppress", email, reason: WEBHOOK_SUPPRESSION_REASONS[type] }
}

/**
 * The address to look up for a confirmation welcome (SP-7), or undefined. Only a `subscribe` event in the one live
 * audience, with a well-formed address. The event alone is not proof of consent: the caller reads the member back
 * from Mailchimp and sends only when confirmedWelcomeBrands finds a confirmed (subscribed) brand-site sign-up.
 */
export function welcomeOnConfirmEmail(fields: Record<string, string | undefined>, audienceId: string | undefined): string | undefined {
  if ((fields.type ?? "").trim() !== "subscribe") return undefined
  if (!audienceId || (fields["data[list_id]"] ?? "").trim() !== audienceId) return undefined
  return webhookEmail(fields["data[email]"])
}

/**
 * The sign-up tag each brand site's newsletter form sets (its NEWSLETTER_TAGS), and the welcome it gets once the member
 * confirms. Only these site tags count: the canonical brand:* tags are also set by the CRM push, which is not a
 * double opt-in sign-up. Read only; this module writes no tags.
 */
export const CONFIRMED_WELCOME_TAGS: Readonly<Record<string, WelcomeBrand>> = {
  "web-ampdproject": "ampd",
  "web-salutetotroops": "salutetotroops",
  "web-txmxboxing": "txmx",
}

/**
 * The brand welcomes a member is due, from the member as Mailchimp returns it: none unless the status is exactly
 * "subscribed" (pending, unsubscribed, cleaned and archived get nothing), then one per brand-site sign-up tag.
 * sendWelcomeEmail still checks suppression and sends each brand once per address, ever.
 */
export function confirmedWelcomeBrands(member: { status?: unknown; tags?: unknown } | null | undefined): WelcomeBrand[] {
  if (!member || member.status !== "subscribed" || !Array.isArray(member.tags)) return []
  const brands = new Set<WelcomeBrand>()
  for (const tag of member.tags) {
    const name = typeof tag === "object" && tag && typeof (tag as { name?: unknown }).name === "string" ? (tag as { name: string }).name : ""
    const brand = Object.hasOwn(CONFIRMED_WELCOME_TAGS, name) ? CONFIRMED_WELCOME_TAGS[name] : undefined
    if (brand) brands.add(brand)
  }
  return [...brands]
}

/** A pending-welcome row's id: `<brand>__<email>` (lib/firestore-welcome-pending.ts). */
export function pendingWelcomeId(brand: WelcomeBrand, email: string): string {
  return `${brand}__${email.trim().toLowerCase()}`
}

export interface PendingWelcome {
  brand: string
  signupSite?: string
}

export interface ConfirmWelcome {
  brand: WelcomeBrand
  signupSite?: string
  /** True when a pending-welcome row asked for it; the row is cleared once the welcome is settled. */
  fromPending: boolean
}

/**
 * The welcomes due when a member's double opt-in is confirmed (review 2026-12-09, M2): none unless the member, as read
 * back from Mailchimp, is exactly "subscribed"; then one per brand-site sign-up tag (confirmedWelcomeBrands) and one per
 * pending-welcome row a 434media.com form left for the address. One per brand; a row's signup site is kept. An unknown
 * brand in a row is ignored.
 */
export function welcomesOnConfirm(
  member: { status?: unknown; tags?: unknown } | null | undefined,
  pending: PendingWelcome[],
): ConfirmWelcome[] {
  if (!member || member.status !== "subscribed") return []
  const out = new Map<WelcomeBrand, ConfirmWelcome>()
  for (const brand of confirmedWelcomeBrands(member)) out.set(brand, { brand, fromPending: false })
  for (const p of pending) {
    if (!isWelcomeBrand(p.brand)) continue
    out.set(p.brand, { brand: p.brand, ...(p.signupSite ? { signupSite: p.signupSite } : {}), fromPending: true })
  }
  return [...out.values()]
}

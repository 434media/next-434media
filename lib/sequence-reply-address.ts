/**
 * The reply address of a sequence email, `reply+<leadId>@<SEQUENCE_INBOUND_DOMAIN>`: how it is made and how a reply to
 * it is read back (app/api/webhooks/resend-inbound/route.ts). One module for both, so they cannot drift apart.
 *
 * A lead's id has capitals in it, and Firestore ids are exact. So the id is taken from the address as it was sent;
 * only the `reply+` prefix and the domain, which are ours, are compared without case.
 */

const PREFIX = "reply+"

export function sequenceReplyAddress(leadId: string, domain: string): string {
  return `${PREFIX}${leadId}@${domain}`
}

/**
 * The lead id in the first recipient that is our own reply address, or null.
 *
 * Deliberately not a pattern match. The question is not "does this string contain something shaped like reply+X@" but
 * "is this recipient OUR address, and if so what is the lead id". The local part must begin with exactly `reply+` and
 * the domain must be exactly ours: a substring search let `noreply+xyz@vendor.com` yield "xyz", and
 * `reply+<id>@attacker.com` match, so mail that also named such an address could stop a lead's sequence, mark it
 * engaged and forward content to the rep. The svix signature does not help: the webhook is genuine, the header content
 * is not ours. The one regex left unwraps a display name.
 */
export function leadIdFromRecipients(recipients: string[], inboundDomain: string | undefined): string | null {
  const domain = inboundDomain?.trim().toLowerCase()
  // No configured domain means nothing can be verified as ours.
  if (!domain) return null

  for (const r of recipients) {
    const angle = r.match(/<([^>]*)>/)
    // A bare value may still be a comma/semicolon-separated list.
    const candidates = angle ? [angle[1]] : r.split(/[,;]/)
    for (const candidate of candidates) {
      const addr = candidate.trim().replace(/^["']|["']$/g, "")
      const at = addr.lastIndexOf("@")
      if (at < 0 || addr.slice(at + 1).toLowerCase() !== domain) continue
      const local = addr.slice(0, at)
      if (local.slice(0, PREFIX.length).toLowerCase() !== PREFIX) continue
      const leadId = local.slice(PREFIX.length)
      if (leadId) return leadId
    }
  }
  return null
}

/**
 * The lead a reply is for: by its exact id, or, when a mail system changed the address's case on the way, the one lead
 * in a running sequence whose id differs only by case. Two such leads are never guessed between.
 */
export async function matchReplyLead<L extends { id: string }>(
  leadId: string,
  read: { byId: (id: string) => Promise<L | null>; active: () => Promise<L[]> },
): Promise<L | null> {
  const exact = await read.byId(leadId)
  if (exact) return exact
  const same = (await read.active()).filter((l) => l.id.toLowerCase() === leadId.toLowerCase())
  return same.length === 1 ? same[0] : null
}

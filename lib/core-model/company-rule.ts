// The founder's rule for creating a company from a contact (TSK-117; founder, 2026-12-15, recorded in 434-context
// `04 Build/434_Core_Data_Model_Spec.md`, "The company comes from the person, never from the phone's notes"):
//
//   1. the company of the person's business email domain. A free mailbox provider (gmail.com, yahoo.com and the
//      rest of FREE_MAIL_DOMAINS) never counts;
//   2. otherwise, the company on a card the person supplied: their email signature, or a contact card they sent;
//   3. otherwise, nothing is made: a person adds the company from the contact's Edit;
//   4. never from the phone's company or notes field. He uses that field for notes ("<Company> Co Founder",
//      "<Company> Treasurer"), which is how the CRM filled with companies that do not exist.
//
// Pure, so it is tested directly (lib/__tests__/core-model-lookup.test.ts). Applied in lib/core-model/service.ts to a
// contact with the source `google_contacts`, and by the Cleanup's add runs (./cleanup-add.ts).

import { FREE_MAIL_DOMAINS, domainFromEmail, normalizeDomain, normalizeEmail, organizationNameKey } from "./identity"

/** A card the person themself supplied. Never the phone's own company field: that is the founder's note. */
export interface SuppliedCard {
  /** Where the person supplied it. */
  via: "email_signature" | "contact_card"
  company?: string
  website?: string
}

export type CompanyChoice =
  /** Step 1: the business email domain. */
  | { from: "email_domain"; domain: string }
  /** Step 2: the card. A card with a business website is matched by its domain; otherwise by its company name. */
  | { from: "supplied_card"; domain?: string; name?: string }
  /** Step 3: nothing qualifies. No Organization is made; a person adds one from the contact's Edit. */
  | { from: "ask_founder" }

/**
 * Which company a contact's Organization comes from, by the founder's rule. `emails` are the person's own addresses,
 * in order; the first business domain wins. The phone's company field is deliberately not an input.
 */
export function companyFromContact(input: { emails: Array<string | undefined>; card?: SuppliedCard }): CompanyChoice {
  for (const e of input.emails) {
    const domain = domainFromEmail(normalizeEmail(e))
    if (domain) return { from: "email_domain", domain }
  }
  const card = input.card
  if (card && (card.via === "email_signature" || card.via === "contact_card")) {
    const site = normalizeDomain(card.website)
    const domain = site && !FREE_MAIL_DOMAINS.has(site) ? site : ""
    const name = (card.company ?? "").trim()
    if (domain || organizationNameKey(name)) return { from: "supplied_card", ...(domain ? { domain } : {}), ...(name ? { name } : {}) }
  }
  return { from: "ask_founder" }
}

// The duplicate rule (spec rule 1): a Person is matched by email and an Organization by website domain.
// Matching only: nothing here merges. A merge is an explicit, logged action (lib/core-model/service.ts).

/** Trimmed, lower-case; empty when it is not an address. */
export function normalizeEmail(value: unknown): string {
  if (typeof value !== "string") return ""
  const email = value.trim().toLowerCase()
  // Checked by hand, not by a regular expression: the old pattern backtracked polynomially on long hostile input
  // from the public contact form (CodeQL js/polynomial-redos, alert 106). 254 is the longest valid address.
  if (email.length > 254 || /\s/.test(email)) return ""
  const at = email.indexOf("@")
  if (at < 1 || at !== email.lastIndexOf("@")) return ""
  const domain = email.slice(at + 1)
  return domain.slice(1, -1).includes(".") ? email : ""
}

/**
 * Mailbox providers whose domain says nothing about the company. An address on one of these never makes or
 * matches an Organization.
 */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "mail.com",
  "zoho.com",
  "yandex.com",
  "att.net",
  "sbcglobal.net",
  "comcast.net",
  "verizon.net",
  "charter.net",
  "cox.net",
  "hey.com",
  "fastmail.com",
])

/**
 * 434's own domains. An Organization on one of these is 434 itself: never a prospect or client, never scored and
 * never looked up. A subdomain (send.434media.com) counts as the domain.
 */
export const OWN_DOMAINS: ReadonlySet<string> = new Set(["434media.com"])

export function isOwnDomain(domain: unknown): boolean {
  const d = normalizeDomain(domain)
  if (!d) return false
  for (const own of OWN_DOMAINS) if (d === own || d.endsWith(`.${own}`)) return true
  return false
}

/** A host as an Organization domain: lower-case, no `www.`, no port. Empty when unusable. */
export function normalizeDomain(value: unknown): string {
  if (typeof value !== "string") return ""
  let host = value.trim().toLowerCase()
  if (!host) return ""
  if (host.includes("://")) {
    try {
      host = new URL(host).hostname
    } catch {
      return ""
    }
  } else {
    host = host.split(/[/?#]/)[0]
  }
  host = host.replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "")
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : ""
}

/** The company domain an email implies, or empty for a free-mail or unusable address. */
export function domainFromEmail(email: unknown): string {
  const normalized = normalizeEmail(email)
  if (!normalized) return ""
  const domain = normalizeDomain(normalized.split("@")[1])
  return domain && !FREE_MAIL_DOMAINS.has(domain) ? domain : ""
}

/** The Organization domain from a website, else from an email. */
export function organizationDomain(input: { website?: unknown; email?: unknown }): string {
  const fromSite = normalizeDomain(input.website)
  if (fromSite && !FREE_MAIL_DOMAINS.has(fromSite)) return fromSite
  return domainFromEmail(input.email)
}

/** A key for an Organization with no domain: its name, folded. Used only to group read-time records. */
export function organizationNameKey(name: unknown): string {
  if (typeof name !== "string") return ""
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(inc|llc|ltd|co|corp|corporation|company|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

const NAME_TITLES = /\b(jr|sr|ii|iii|iv|md|phd|esq|mba|cpa|dr|mr|mrs|ms)\b/g

/**
 * Keys a person's name can be matched on. Accents, case, punctuation, titles, suffixes and a quoted or bracketed
 * nickname are folded, and "Last, First" is also read as "First Last". Two keys per reading: the whole name without
 * spaces ("deLuna" is "de Luna"), and the first and last word (a middle name on one side only). A single word is no key
 * (it would match anyone with that first name), so the list may be empty.
 */
export function personNameKeys(name: unknown): string[] {
  if (typeof name !== "string" || name.includes("@")) return []
  const words = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/["\u201c(\[][^"\u201d)\]]*["\u201d)\]]/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(NAME_TITLES, " ")
      .split(" ")
      .filter(Boolean)
  const readings = [words(name)]
  const [last, first, ...rest] = name.split(",")
  if (first !== undefined && !rest.length) readings.push(words(`${first} ${last}`))
  const keys = new Set<string>()
  for (const w of readings) {
    if (w.length < 2) continue
    keys.add(w.join(""))
    const [a, z] = [w[0], w[w.length - 1]]
    if (a.length > 1 && z.length > 1 && a !== "the") keys.add(`${a} ${z}`)
  }
  return Array.from(keys)
}

/** A company name without spaces or punctuation, to find it inside a phone note. Under four characters is no key. */
export function companyNoteKey(name: unknown): string {
  const key = organizationNameKey(name).replace(/ /g, "")
  return key.length >= 4 ? key : ""
}

/** A phone number's last ten digits, or "" when it holds fewer. */
export function phoneKey(phone: unknown): string {
  const digits = typeof phone === "string" ? phone.replace(/\D/g, "") : ""
  return digits.length >= 10 ? digits.slice(-10) : ""
}

/** The Person in `people` holding this email, if any. Merged-away records never match. */
export function matchPerson<T extends { emails: string[]; merged_into?: string }>(
  people: T[],
  email: unknown,
): T | undefined {
  const key = normalizeEmail(email)
  if (!key) return undefined
  return people.find((p) => !p.merged_into && p.emails.includes(key))
}

/** The Organization in `orgs` on this domain, if any. */
export function matchOrganization<T extends { domain?: string; merged_into?: string }>(
  orgs: T[],
  domain: unknown,
): T | undefined {
  const key = normalizeDomain(domain)
  if (!key) return undefined
  return orgs.find((o) => !o.merged_into && o.domain === key)
}

/** First and last name from one display name. */
export function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { firstName: "", lastName: "" }
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") }
}

import { POSTAL_ADDRESS } from "./email-templates/welcome"
import { BROADCAST_PLACEHOLDERS } from "./core-model/messages"
import { unsubscribeUrl } from "./unsubscribe-token"

/**
 * What every outreach email carries, the 1:1 send and each step of the sequence alike: 434 MEDIA's postal address and
 * a working opt-out (outbound-compliance §3). The link is the signed one the welcome and the broadcasts use. It
 * suppresses the address, and both outreach paths read the suppression list before every send.
 *
 * Drafts close with {{unsubscribe}} on its own line, for the sender to fill in. That line is replaced here. Any other
 * {{placeholder}} was meant for a person to fill, so a draft that still holds one is refused, never sent as it is.
 */
const UNSUBSCRIBE_LINE = /^[ \t]*\{\{\s*unsubscribe\s*\}\}[ \t]*$/gim
const PLACEHOLDER = /\{\{[^{}\n]*\}\}/g

/** The placeholders still in a draft that nobody filled in, each once. An empty list means it can go out. */
export function unfilledPlaceholders(...parts: string[]): string[] {
  return [...new Set(parts.flatMap((p) => p.replace(UNSUBSCRIBE_LINE, "").match(PLACEHOLDER) ?? []))]
}

function withFooter(body: string, link: string): string {
  return `${body.replace(UNSUBSCRIBE_LINE, "").trimEnd()}\n\n—\n${POSTAL_ADDRESS}\nUnsubscribe: ${link}`
}

export interface OutreachEmail {
  /** The body as the person receives it. */
  text: string
  /** The one-click opt-out a mail program shows beside the sender's name (RFC 8058). */
  headers: Record<string, string>
  /** The body as the CRM keeps it: the same words, with a placeholder where the person's own signed link was. */
  recordText: string
}

/** The draft with the address and opt-out added. Throws when the link cannot be signed, so nothing goes out without one. */
export function outreachEmail(to: string, body: string): OutreachEmail {
  const link = unsubscribeUrl(process.env.NEXT_PUBLIC_APP_URL || "https://www.434media.com", to)
  return {
    text: withFooter(body, link),
    headers: { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    recordText: withFooter(body, BROADCAST_PLACEHOLDERS.unsubscribeUrl),
  }
}

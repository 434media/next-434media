/**
 * Two of the Chief of Staff's hard rules on what it writes, enforced where the connector can (434 build sequence V1
 * item 4; founder, 2026-12-02, "approve", Slice A):
 *  - the founder's sign-off (founder, 2026-12-01): every email or draft written for the founder ends with exactly
 *    FOUNDER_SIGNOFF, with its blank lines, and nothing after it;
 *  - no wrapped links (founder, 2026-12-02): a URL from an email is unwrapped before it goes in a draft. A Google
 *    redirect (`google.com/url?q=`), an Outlook SafeLink or another tracking or security redirect never does.
 *
 * `save_draft` refuses a draft that breaks either. A send goes out through the person's own Gmail connector, so by the
 * time `log_sent_email` or `log_email` is called it has gone: those record the breach as a flag instead.
 *
 * Pure.
 */

export const FOUNDER_SIGNOFF = "V/r,\n\n-M\n\nSent by Polí 🧸"

/** What a draft or a sent email broke. */
export type DraftFlag = "signoff-missing" | "wrapped-link"

/** Text compared as a person sees it: NFC, no emoji variation selector, Unix line ends, no trailing spaces. */
const norm = (s: string) => s.normalize("NFC").replace(/️/g, "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trimEnd()

/** Whether the text ends with the founder's sign-off block, exactly, on lines of its own, with nothing after it. */
export function endsWithFounderSignoff(text: string): boolean {
  const t = norm(text)
  const s = norm(FOUNDER_SIGNOFF)
  return t === s || t.endsWith(`\n${s}`)
}

/**
 * Redirects that wrap a link: Google's, Outlook SafeLinks, Proofpoint, Barracuda, Mimecast, Facebook and Instagram,
 * YouTube's, and the click trackers of Mailchimp, SendGrid and HubSpot.
 */
const WRAPPERS: [string, RegExp][] = [
  ["google.com/url", /\bhttps?:\/\/(?:www\.)?google\.[a-z.]{2,7}\/url\?/i],
  ["safelinks", /\bhttps?:\/\/[a-z0-9.-]*safelinks\.protection\.outlook\.com\//i],
  ["urldefense", /\bhttps?:\/\/urldefense(?:\.proofpoint)?\.com\//i],
  ["linkprotect", /\bhttps?:\/\/linkprotect\.cudasvc\.com\//i],
  ["mimecast", /\bhttps?:\/\/[a-z0-9.-]*mimecast\.com\/s\//i],
  ["facebook", /\bhttps?:\/\/l\.(?:facebook|instagram)\.com\/l\.php/i],
  ["youtube", /\bhttps?:\/\/(?:www\.)?youtube\.com\/redirect\?/i],
  ["mailchimp", /\bhttps?:\/\/[a-z0-9.-]*list-manage\.com\/track\/click/i],
  ["sendgrid", /\bhttps?:\/\/[a-z0-9.-]*\.ct\.sendgrid\.net\/ls\/click/i],
  ["hubspot", /\bhttps?:\/\/[a-z0-9.-]*\.hubspotlinks\.com\//i],
]

/** The kinds of wrapped link in the text, each once. */
export function wrappedLinks(text: string): string[] {
  return WRAPPERS.filter(([, re]) => re.test(text)).map(([name]) => name)
}

/** What this text breaks. The sign-off is checked only for the founder; wrapped links for everyone (SOP §4 step 4). */
export function draftFlags(text: string, founder: boolean): DraftFlag[] {
  const flags: DraftFlag[] = []
  if (founder && !endsWithFounderSignoff(text)) flags.push("signoff-missing")
  if (wrappedLinks(text).length) flags.push("wrapped-link")
  return flags
}

/** Why save_draft refuses this body, in words the assistant can act on, or null. */
export function draftRuleProblem(text: string, founder: boolean): string | null {
  const problems: string[] = []
  if (founder && !endsWithFounderSignoff(text)) problems.push(`A draft for the founder ends with exactly this block, with its blank lines and nothing after it:\n\n${FOUNDER_SIGNOFF}`)
  const wrapped = wrappedLinks(text)
  if (wrapped.length) problems.push(`The draft has a wrapped link (${wrapped.join(", ")}). Use the decoded target URL instead (for google.com/url?q=<target>, the decoded <target>), never the redirect.`)
  return problems.length ? `${problems.join("\n\n")}\n\nNothing was saved.` : null
}

/** The ledger's reason code for a logged send that broke a rule, or undefined. */
export const flagReason = (flags: DraftFlag[]) => (flags.length ? `flagged-${flags.join("-")}` : undefined)

/**
 * A reply draft saved on a CRM task through the 434 connector (`save_draft`, Polí slice 2), as the admin shows it: To
 * do's draft drawer and the task drawer read the stored `reply_draft` through this one parser. Client-safe and pure.
 */
export interface SavedDraftView {
  subject: string
  body: string
  savedAt: string
  skillVersion: string
  hash: string
  /** The Gmail thread's link, when the assistant gave one. */
  threadUrl?: string
}

/** A reply the person's assistant sent from their Gmail and logged (`log_sent_email`), as the task records it. */
export interface SentView {
  at: string
  to: string[]
  subject: string
  threadUrl?: string
}

const GMAIL = /^https:\/\/mail\.google\.com\//
const gmailLink = (v: unknown) => (typeof v === "string" && GMAIL.test(v) ? v : undefined)

/** The stored `sent` mark as shown, or undefined. */
export function sentOf(v: unknown): SentView | undefined {
  if (!v || typeof v !== "object") return undefined
  const d = v as Record<string, unknown>
  if (typeof d.at !== "string") return undefined
  const threadUrl = gmailLink(d.thread_url)
  return { at: d.at, to: Array.isArray(d.to) ? d.to.filter((x): x is string => typeof x === "string") : [], subject: typeof d.subject === "string" ? d.subject : "", ...(threadUrl ? { threadUrl } : {}) }
}

/** The stored value as a draft, or undefined when it is not one. */
export function savedDraftOf(v: unknown): SavedDraftView | undefined {
  if (!v || typeof v !== "object") return undefined
  const d = v as Record<string, unknown>
  if (typeof d.body !== "string" || !d.body.trim()) return undefined
  const s = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : "")
  const threadUrl = gmailLink(d.thread_url)
  return { subject: s("subject"), body: d.body, savedAt: s("saved_at"), skillVersion: s("skill_version"), hash: s("hash"), ...(threadUrl ? { threadUrl } : {}) }
}

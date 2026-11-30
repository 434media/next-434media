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
}

/** The stored value as a draft, or undefined when it is not one. */
export function savedDraftOf(v: unknown): SavedDraftView | undefined {
  if (!v || typeof v !== "object") return undefined
  const d = v as Record<string, unknown>
  if (typeof d.body !== "string" || !d.body.trim()) return undefined
  const s = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : "")
  return { subject: s("subject"), body: d.body, savedAt: s("saved_at"), skillVersion: s("skill_version"), hash: s("hash") }
}

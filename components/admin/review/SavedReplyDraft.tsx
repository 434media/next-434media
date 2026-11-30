"use client"

// A reply draft saved on a task through the 434 connector (save_draft, Polí slice 2; Display Standard 3.14, Provisional):
// the subject and the full text, read in full, with Open in Gmail when the thread is known and Copy as the fallback.
// Nothing here sends. The person tells their own assistant "send it": it sends from their Gmail, in the thread, and logs
// the send (log_sent_email), which completes the task (founder, 2026-11-30: "his instruction is the approval").
// Shown in To do's saved-draft drawer and in the task drawer, with the sent state once logged.

import { useState } from "react"
import { Check, Copy, ExternalLink, Send } from "lucide-react"
import type { SavedDraftView, SentView } from "@/lib/connector-434/draft-view"

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—")

/** Open in Gmail (when the thread is known) and the two Copy buttons, right-aligned. */
export function CopyDraftButtons({ draft }: { draft: SavedDraftView }) {
  const [copied, setCopied] = useState<"subject" | "body" | null>(null)
  const copy = async (what: "subject" | "body") => {
    try {
      await navigator.clipboard.writeText(what === "subject" ? draft.subject : draft.body)
      setCopied(what)
      setTimeout(() => setCopied(null), 2000)
    } catch {
      setCopied(null)
    }
  }
  const btn = "inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs font-medium"
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {draft.threadUrl && (
        <a href={draft.threadUrl} target="_blank" rel="noopener noreferrer" className={`${btn} border-neutral-200 text-neutral-700 hover:bg-neutral-50`}>
          <ExternalLink className="w-3.5 h-3.5" /> Open in Gmail
        </a>
      )}
      {draft.subject && (
        <button type="button" onClick={() => void copy("subject")} className={`${btn} border-neutral-200 text-neutral-700 hover:bg-neutral-50`}>
          {copied === "subject" ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />} {copied === "subject" ? "Copied" : "Copy subject"}
        </button>
      )}
      <button type="button" onClick={() => void copy("body")} className={`${btn} border-neutral-900 bg-neutral-900 text-white hover:bg-neutral-800`}>
        {copied === "body" ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />} {copied === "body" ? "Copied" : "Copy draft"}
      </button>
    </div>
  )
}

/** The draft itself: subject and full text in the reply box the intake draft drawer uses, with when and which version. */
export function SavedReplyDraft({ draft, withButtons = false }: { draft: SavedDraftView; withButtons?: boolean }) {
  return (
    <div>
      <div className="text-[10px] font-medium uppercase tracking-wide text-neutral-400">The reply draft, as saved</div>
      <div className="mt-1 rounded-lg border border-neutral-200 bg-white px-3 py-3">
        <div className="text-sm font-medium text-neutral-900">{draft.subject || <span className="text-neutral-400">No subject</span>}</div>
        <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-neutral-800">{draft.body}</p>
      </div>
      <p className="mt-1 text-[11px] text-neutral-500">
        Saved {when(draft.savedAt)}{draft.skillVersion ? ` · ${draft.skillVersion}` : ""}{draft.hash ? <span className="font-mono text-neutral-400"> · hash {draft.hash.slice(0, 12)}</span> : null}
      </p>
      <p className="mt-1 text-[11px] text-neutral-500">Nothing sends from here. Tell your assistant &ldquo;send it&rdquo;: it sends from your Gmail, in the thread, and this task completes. Or copy it into your own mail.</p>
      {withButtons && <div className="mt-2"><CopyDraftButtons draft={draft} /></div>}
    </div>
  )
}

/** The reply as sent: when, to whom, the subject, and the thread. The full text is on the contact's message record. */
export function SentReply({ sent }: { sent: SentView }) {
  return (
    <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2">
      <div className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide text-emerald-700"><Send className="w-3 h-3" /> Sent</div>
      <p className="mt-0.5 text-sm text-neutral-800">{when(sent.at)}{sent.to.length ? ` to ${sent.to.join(", ")}` : ""}</p>
      {sent.subject && <p className="text-xs text-neutral-600">{sent.subject}</p>}
      <p className="mt-1 text-[11px] text-neutral-500">
        Sent from your Gmail by your assistant, on your instruction. The full email is kept on the contact&rsquo;s record.
        {sent.threadUrl && <> <a href={sent.threadUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-neutral-700 underline underline-offset-2">Open in Gmail</a></>}
      </p>
    </div>
  )
}

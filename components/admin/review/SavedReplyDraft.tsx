"use client"

// A reply draft saved on a task through the 434 connector (save_draft, Polí slice 2; Display Standard 3.14, Provisional):
// the subject and the full text, read before anything is copied, with Copy for each. Nothing here sends: the person
// pastes it into their own mail, so the reply stays in its thread. Shown in To do's draft drawer and in the task drawer.

import { useState } from "react"
import { Check, Copy } from "lucide-react"
import type { SavedDraftView } from "@/lib/connector-434/draft-view"

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—")

/** The two Copy buttons, right-aligned, Copy draft the primary action. */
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
      <p className="mt-1 text-[11px] text-neutral-500">Nothing sends from here. Copy it into your own mail, send it there, then complete the task.</p>
      {withButtons && <div className="mt-2"><CopyDraftButtons draft={draft} /></div>}
    </div>
  )
}

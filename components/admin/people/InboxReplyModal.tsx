"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, X, Send, AlertCircle, Mail, MessageSquare } from "lucide-react"
import { withStepUp } from "@/components/admin/agents/step-up"

// Compose modal for answering a website inquiry by hand via Resend. Opens from
// "Write reply" on an arrival in the People Inbox (it began in the old
// /admin/inbox, retired 2026-11-17).
//
// Design notes:
//  - Centered modal overlay (drawer stays in place behind the backdrop).
//  - Pre-populates `Hi {firstName},` greeting and a subject; blank body so
//    the rep types the actual response. The signature is intentionally NOT
//    pre-populated — most reps have their own.
//  - Original message is shown read-only above the form so the rep has
//    context without scrolling back to the drawer.
//  - On send: the server records the reply and takes the arrival out of the
//    People Inbox (saved as a contact); onSent says whether that happened.

interface ContactFormSubmissionLite {
  id: string
  firstName: string
  lastName: string
  email: string
  message?: string
  source: string
}

interface InboxReplyModalProps {
  open: boolean
  submission: ContactFormSubmissionLite | null
  onClose: () => void
  /**
   * Called after a successful send. `closed` says whether the arrival left
   * the People Inbox; when false the parent says so, so it can be saved or
   * dismissed by hand.
   */
  onSent: (submissionId: string, closed: boolean) => void
  onError: (message: string) => void
}

function defaultSubject(submission: ContactFormSubmissionLite | null): string {
  if (!submission) return ""
  return "Re: Your inquiry to 434 Media"
}

function defaultBody(submission: ContactFormSubmissionLite | null): string {
  if (!submission) return ""
  const first = submission.firstName?.trim() || "there"
  // Greeting, one blank line, then the cursor: focus puts the caret at the
  // end of this text, so the rep can start typing immediately.
  return `Hi ${first},\n\n`
}

// Stage 5c — starter templates for the three most common reply patterns.
// The rep can pick one, then edit; signature is intentionally generic since
// most reps have their own. Calendar links use a `[add link]` placeholder
// so the rep is forced to drop in their actual scheduler URL.
//
// Templates are versioned with the codebase. If reps want to edit them
// without deploys, move to Firestore later.
interface ReplyTemplate {
  key: string
  label: string
  build: (firstName: string) => string
}

const REPLY_TEMPLATES: ReplyTemplate[] = [
  {
    key: "acknowledge",
    label: "Acknowledge",
    build: (first) =>
      `Hi ${first || "there"},\n\nThanks for reaching out — got your message. ` +
      `I'll follow up properly within 24 hours.\n\nBest,\n`,
  },
  {
    key: "qualify",
    label: "Qualify",
    build: (first) =>
      `Hi ${first || "there"},\n\nThanks for reaching out. To make sure we point you to the right ` +
      `person on our team, could you share a bit more about timing, scope, and what kind of ` +
      `partnership you're imagining?\n\nBest,\n`,
  },
  {
    key: "schedule",
    label: "Schedule a call",
    build: (first) =>
      `Hi ${first || "there"},\n\nThanks for reaching out — would love to find time to talk.\n\n` +
      `Here's my calendar: [add link]\n\nBest,\n`,
  },
]

export function InboxReplyModal({
  open,
  submission,
  onClose,
  onSent,
  onError,
}: InboxReplyModalProps) {
  const [subject, setSubject] = useState("")
  const [body, setBody] = useState("")
  const [isSending, setIsSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)

  // Reset form whenever the modal opens for a new submission. The parent passes a new object each time it draws, so this
  // watches the id: a reply being typed, or waiting for Touch ID, is never replaced by the starter text.
  const submissionId = submission?.id
  useEffect(() => {
    if (!open || !submission) return
    setSubject(defaultSubject(submission))
    setBody(defaultBody(submission))
    setError(null)
    setIsSending(false)
    // Put the caret at the end of the starter text (some browsers leave it at the start).
    const raf = requestAnimationFrame(() => {
      const el = bodyRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    })
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- by id, as above
  }, [open, submissionId])

  // Esc to close (when not sending — don't lose draft mid-send)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isSending) onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, isSending, onClose])

  const fullName = useMemo(() => {
    if (!submission) return ""
    return `${submission.firstName ?? ""} ${submission.lastName ?? ""}`.trim() || submission.email
  }, [submission])

  if (!open || !submission) return null

  const canSend = subject.trim().length > 0 && body.trim().length > 0 && !isSending

  const handleSend = async () => {
    if (!canSend || !submission) return
    setIsSending(true)
    setError(null)
    try {
      // Only the founder's own session is asked for Touch ID (lib/founder-step-up.ts); the server decides.
      const res = await withStepUp(() => fetch(`/api/admin/contact-forms/${submission.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: submission.email,
          subject: subject.trim(),
          body,
        }),
      }))
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to send reply")
      }
      onSent(submission.id, data.closed === true)
      onClose()
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to send reply"
      setError(msg)
    } finally {
      setIsSending(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-black/40 animate-in fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSending) onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="reply-modal-title"
    >
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-neutral-200">
          <div className="min-w-0">
            <h2
              id="reply-modal-title"
              className="text-[15px] font-semibold text-neutral-900 truncate"
            >
              Reply to {fullName}
            </h2>
            <p className="text-[12px] text-neutral-500 mt-0.5 truncate">
              {submission.email} · {submission.source}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSending}
            aria-label="Close"
            className="p-1.5 text-neutral-400 hover:text-neutral-700 hover:bg-neutral-100 rounded-md transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Original message — read-only context. Hidden if the inquiry
              had no message body (rare but possible). */}
          {submission.message && (
            <div>
              <div className="flex items-center gap-1.5 mb-1.5 text-[10px] font-semibold text-neutral-400 uppercase tracking-wider">
                <MessageSquare className="w-3 h-3" />
                Their message
              </div>
              <div className="rounded-md bg-neutral-50 border border-neutral-200/70 px-3 py-2 text-[12px] text-neutral-700 whitespace-pre-wrap leading-relaxed max-h-32 overflow-y-auto">
                {submission.message}
              </div>
            </div>
          )}

          {/* To field — locked to the submitter's email. Display-only so the
              rep can't accidentally retype and misdirect the reply. */}
          <div>
            <label className="block text-[10px] font-semibold text-neutral-400 uppercase tracking-wider mb-1">
              To
            </label>
            <div className="flex items-center gap-2 px-2.5 py-1.5 border border-neutral-200 rounded-sm bg-neutral-50 text-[13px] text-neutral-700">
              <Mail className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
              <span className="truncate">{submission.email}</span>
            </div>
          </div>

          {/* Subject */}
          <div>
            <label
              htmlFor="reply-subject"
              className="block text-[10px] font-semibold text-neutral-400 uppercase tracking-wider mb-1"
            >
              Subject
            </label>
            <input
              id="reply-subject"
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              disabled={isSending}
              className="w-full px-2.5 py-1.5 border border-neutral-200 rounded-sm focus:outline-none focus:ring-1 focus:ring-neutral-900 focus:border-neutral-900 text-[13px] text-neutral-800 disabled:opacity-50"
            />
          </div>

          {/* Body */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <label
                htmlFor="reply-body"
                className="block text-[10px] font-semibold text-neutral-400 uppercase tracking-wider"
              >
                Message
              </label>
              {/* Stage 5c — template chips. Picking one swaps the body
                  wholesale (no append) — the rep can edit afterward. The
                  rep can also clear back to the empty greeting via the
                  Clear chip. */}
              <div className="flex items-center gap-1">
                {REPLY_TEMPLATES.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() =>
                      setBody(t.build(submission.firstName ?? ""))
                    }
                    disabled={isSending}
                    className="px-2 py-0.5 text-[10px] font-medium text-neutral-600 bg-white border border-neutral-200 rounded hover:bg-neutral-50 hover:text-neutral-900 transition-colors disabled:opacity-50"
                    title={`Use the ${t.label.toLowerCase()} template`}
                  >
                    {t.label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setBody(defaultBody(submission))}
                  disabled={isSending}
                  className="px-2 py-0.5 text-[10px] font-medium text-neutral-400 hover:text-neutral-700 transition-colors disabled:opacity-50"
                  title="Clear and start from blank greeting"
                >
                  Clear
                </button>
              </div>
            </div>
            <textarea
              id="reply-body"
              ref={bodyRef}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              disabled={isSending}
              rows={10}
              autoFocus
              className="w-full px-2.5 py-1.5 border border-neutral-200 rounded-sm focus:outline-none focus:ring-1 focus:ring-neutral-900 focus:border-neutral-900 text-[13px] text-neutral-800 leading-relaxed font-normal resize-none disabled:opacity-50"
            />
          </div>

          {/* Error */}
          {error && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-md bg-red-50 border border-red-200/70 text-[12px] text-red-700">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span className="leading-relaxed">{error}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-neutral-200 bg-neutral-50">
          <p className="text-[11px] text-neutral-500 truncate">
            Replies route to your inbox.
          </p>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={isSending}
              className="px-3 py-1.5 text-[12px] font-medium text-neutral-700 hover:bg-neutral-100 rounded-md transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSend}
              disabled={!canSend}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium text-white bg-neutral-900 rounded-md hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {isSending ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              {isSending ? "Sending…" : "Send reply"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

"use client"

// The skill scout's To do row and its drawer (434 build sequence V1 item 5, slice 2; Display Standard §3.14,
// Provisional). A proposal is one founder-owned task (`source: "skill-scout"`) that the scout's daily pass raised: a
// skill whose evidence crossed a line. The row opens the Scout drawer (?scout=<id>, also the Today line's link), which
// shows each trigger with the records it cites, his own reasons among them, and takes his decision: **Approve: build
// it** (the build coordinator gives it its own place in the build sequence first) or **Not now**, with a reason.
// Nothing here changes a skill, calls a model or sends.

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { Clock, ExternalLink, Telescope } from "lucide-react"
import { DetailDrawer } from "@/components/admin/DetailDrawer"
import { Pill, when } from "@/components/admin/review/DraftDrawer"
import { NextPill } from "@/components/admin/people/NextPill"
import { NOT_NOW_REASONS, NOTE_MAX, type NotNowReason, type ScoutDrawer as Proposal } from "@/lib/agent/scout"
import type { AssignedTaskRow } from "@/lib/core-model/waiting"
import { isOpenTask } from "@/lib/task-rule"

/** The Scout drawer's address on To do: Mine stays under it. */
export const scoutHref = (id: string) => `/admin/todo?scout=${encodeURIComponent(id)}`
const taskHref = (id: string) => `/admin/todo?openTask=${encodeURIComponent(id)}`

const STATUS_WORDS: Record<string, string> = { to_do: "To do", in_progress: "In progress", ready_for_review: "Ready for review" }

/** "Dec 8" from YYYY-MM-DD, read as a calendar day, not a UTC instant. */
function dueLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number)
  if (!y || !m || !d) return day
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

/**
 * One proposal on Mine (founder only), among the task rows: its title ("Improve <skill>?" and what crossed the line),
 * a **Skill scout** pill (`neutral-900` on white, with a telescope icon), the reference pill, a status pill unless it
 * is not started, the **Next** pill once someone else moves it next (after Approve: "Next: Coordinator"), the evidence
 * in one 12 px `neutral-500` line, and at the right "Due" and the date, or an **Overdue** pill. It opens the Scout
 * drawer.
 */
export function ScoutRow({ row }: { row: AssignedTaskRow }) {
  return (
    <li>
      <Link href={scoutHref(row.id)} scroll={false} className="w-full flex flex-col md:flex-row md:items-center gap-2 md:gap-3 px-4 py-3 text-left hover:bg-neutral-50">
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-neutral-900">{row.title}</span>
            <Pill tone="dark"><Telescope className="w-2.5 h-2.5" /> Skill scout</Pill>
            {row.ref && <Pill>{row.ref}</Pill>}
            {row.status !== "not_started" && STATUS_WORDS[row.status] && <Pill>{STATUS_WORDS[row.status]}</Pill>}
            <NextPill label={row.nextOwner} />
          </div>
          {row.detail && <p className="mt-0.5 truncate text-xs text-neutral-500">{row.detail}</p>}
        </div>
        <div className="flex items-center gap-2 md:w-48 md:justify-end text-xs text-neutral-500">
          {row.dueDate ? (
            row.overdue ? (
              <Pill tone="red"><Clock className="w-2.5 h-2.5" /> Overdue · {dueLabel(row.dueDate)}</Pill>
            ) : (
              <span>Due {dueLabel(row.dueDate)}</span>
            )
          ) : (
            <span>{row.createdAt ? when(row.createdAt) : "—"}</span>
          )}
        </div>
      </Link>
    </li>
  )
}

function Field({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] font-medium uppercase tracking-wide text-neutral-400">{label}</div>
      <div className={`mt-0.5 truncate text-sm text-neutral-800 ${mono ? "font-mono" : ""}`}>{children}</div>
    </div>
  )
}

const day = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "—")
const DECISION_WORDS = { approved: "Approved: build it", "not-now": "Not now" } as const

/**
 * The Scout drawer: the shared drawer at the draft drawer's width and inset (§3.15), opened by ?scout=<id> on To do.
 * Top to bottom: a two-column grid (skill, recommendation, raised, due, runs in 28 days, owner); why this is here, in
 * a `neutral-50` box; each trigger in words with the records it cites (his reasons in his words, the failed runs, the
 * exam); then tests and the missing safeguard. The sticky footer holds the decision: **Not now** (outlined), which
 * asks for a reason first, and **Approve: build it** (`neutral-900`), with one optional note (required for Other).
 * A decided proposal shows its decision in place of the buttons. Closing it, or deciding, reads Mine again.
 */
export function ScoutDrawer() {
  const params = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const id = params?.get("scout") ?? null
  const [proposal, setProposal] = useState<Proposal | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState("")
  const [asking, setAsking] = useState(false)
  const [reason, setReason] = useState<NotNowReason | null>(null)

  useEffect(() => {
    setProposal(null)
    setError(null)
    setNote("")
    setAsking(false)
    setReason(null)
    if (!id) return
    let live = true
    void (async () => {
      try {
        const res = await fetch(`/api/admin/agent/scout/${encodeURIComponent(id)}`, { cache: "no-store" })
        const body = (await res.json().catch(() => ({}))) as { proposal?: Proposal; error?: string }
        if (!live) return
        if (res.ok && body.proposal) setProposal(body.proposal)
        else setError(body.error ?? "The proposal could not be read")
      } catch {
        if (live) setError("The proposal could not be read")
      }
    })()
    return () => {
      live = false
    }
  }, [id])

  const close = useCallback(() => {
    const next = new URLSearchParams(params?.toString() ?? "")
    next.delete("scout")
    const qs = next.toString()
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }, [params, pathname, router])

  const decide = async (body: Record<string, unknown>) => {
    if (!id) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/admin/agent/scout/${encodeURIComponent(id)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const out = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new Error(out.error ?? "The decision could not be saved")
      close()
    } catch (e) {
      setError(e instanceof Error ? e.message : "The decision could not be saved")
    } finally {
      setBusy(false)
    }
  }

  if (!id) return <DetailDrawer open={false} onClose={close} title="">{null}</DetailDrawer>
  const p = proposal
  const open = !!p && isOpenTask(p.status)
  const undecided = open && !p?.decision
  const trimmed = note.trim()
  const canConfirm = !!reason && (reason !== "other" || trimmed.length > 0)

  return (
    <DetailDrawer
      open
      onClose={close}
      title={p?.title ?? (error ? "Skill scout proposal" : "Reading…")}
      subtitle={`Skill scout proposal${p?.ref ? ` · ${p.ref}` : ""}`}
      badge={p ? <Pill tone={undecided ? "dark" : "neutral"}>{p.decision ? DECISION_WORDS[p.decision.kind] : open ? "Waits for you" : "Closed"}</Pill> : undefined}
      width="lg"
      footer={
        <div className="space-y-2">
          {error && p && <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}
          {undecided && asking && (
            <div role="radiogroup" aria-label="Why not now" className="flex flex-wrap gap-1.5">
              {(Object.keys(NOT_NOW_REASONS) as NotNowReason[]).map((r) => (
                <button key={r} role="radio" aria-checked={reason === r} onClick={() => setReason(r)} className={`rounded-md border px-2.5 py-1 text-xs font-medium ${reason === r ? "border-neutral-900 bg-neutral-900 text-white" : "border-neutral-200 text-neutral-700 hover:bg-neutral-50"}`}>
                  {NOT_NOW_REASONS[r]}
                </button>
              ))}
            </div>
          )}
          {undecided && (
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={NOTE_MAX}
              placeholder={reason === "other" ? "Your note (required for Other)" : "Your note (optional)"}
              aria-label="Your note"
              className="w-full rounded-md border border-neutral-200 px-2.5 py-1.5 text-sm text-neutral-900 placeholder:text-neutral-400 focus:border-neutral-400 focus:outline-none"
            />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Link href={taskHref(id)} scroll={false} className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900">
              <ExternalLink className="w-3.5 h-3.5" /> Open task
            </Link>
            {undecided ? (
              <div className="flex flex-wrap items-center gap-2">
                {asking ? (
                  <>
                    <button disabled={busy} onClick={() => { setAsking(false); setReason(null) }} className="rounded-md px-2.5 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-100 disabled:opacity-40">Back</button>
                    <button disabled={busy || !canConfirm} onClick={() => void decide({ decision: "not-now", reason, ...(trimmed ? { note: trimmed } : {}) })} className="rounded-md border border-neutral-200 px-3 py-1.5 text-xs font-medium text-neutral-800 hover:bg-neutral-50 disabled:opacity-40">
                      Confirm not now
                    </button>
                  </>
                ) : (
                  <>
                    <button disabled={busy} onClick={() => setAsking(true)} className="rounded-md border border-neutral-200 px-3 py-1.5 text-xs font-medium text-neutral-800 hover:bg-neutral-50 disabled:opacity-40">Not now</button>
                    <button disabled={busy} onClick={() => void decide({ decision: "approve", ...(trimmed ? { note: trimmed } : {}) })} className="rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-40">
                      Approve: build it
                    </button>
                  </>
                )}
              </div>
            ) : p?.decision ? (
              <span className="text-xs text-neutral-600">
                {p.decision.kind === "approved" ? "Approved" : `Not now${p.decision.reason && p.decision.reason !== "not-now" ? `: ${NOT_NOW_REASONS[p.decision.reason as NotNowReason] ?? p.decision.reason}` : ""}`}
                {p.decision.at ? ` on ${day(p.decision.at)}` : ""}
                {p.decision.kind === "approved" && open ? ". Waiting for its build-sequence line." : "."}
              </span>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="space-y-5 px-4 py-4 sm:px-5 sm:py-5">
        {!p ? (
          <p className={`text-sm ${error ? "text-red-700" : "text-neutral-500"}`}>{error ?? "Reading…"}</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Field label="Skill" mono>{p.skill}</Field>
              <Field label="Recommendation">Improve the skill</Field>
              <Field label="Raised">{day(p.raisedAt)}</Field>
              <Field label="Due">{p.due ? dueLabel(p.due) : "—"}</Field>
              <Field label="Runs in 28 days">{p.evidence.runs}</Field>
              <Field label="Owner">{p.evidence.owner ?? "—"}</Field>
            </div>
            <div className="rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2">
              <div className="text-[10px] font-medium uppercase tracking-wide text-neutral-400">Why this is here</div>
              <p className="mt-0.5 text-sm text-neutral-800">{p.triggers.map((t) => t.words).join("; ")}. The skill scout found it in the log by its rules; no model read it.</p>
            </div>
            {p.triggers.map((t) => (
              <section key={`${t.kind}:${t.code}`}>
                <h3 className="text-xs font-medium text-neutral-900">{t.words}</h3>
                <ul className="mt-1.5 space-y-1.5">
                  {t.reasons.map((r) => (
                    <li key={r.id} className="text-xs text-neutral-600">
                      <span className="text-neutral-500">{day(r.at)} · {r.decision} · <span className="font-mono">{r.code}</span></span>
                      {r.words && <p className="mt-0.5 text-neutral-700">“{r.words}”</p>}
                    </li>
                  ))}
                  {t.runs.map((r) => (
                    <li key={r.task} className="text-xs text-neutral-600">
                      <span className="font-mono">{r.task}</span> · {day(r.at)}
                    </li>
                  ))}
                  {t.exam && (
                    <li className="text-xs text-neutral-600 tabular-nums">
                      Exam <span className="font-mono">{t.exam.id}</span> at <span className="font-mono">{t.exam.commit.slice(0, 7)}</span>: {t.exam.pass} of {t.exam.cases} passed
                    </li>
                  )}
                  {!t.reasons.length && !t.runs.length && !t.exam && <li className="text-xs text-neutral-500">No cited record could be read.</li>}
                </ul>
              </section>
            ))}
            <div className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Field label="Tests">
                {p.evidence.latest ? `Latest exam ${p.evidence.latest.pass}/${p.evidence.latest.cases}` : `${p.evidence.suites} exam suite${p.evidence.suites === 1 ? "" : "s"}`}
              </Field>
              <Field label="Missing safeguard" mono>{p.evidence.safeguards.join(", ") || "—"}</Field>
            </div>
            <p className="text-xs text-neutral-500">Approve gives the fix its own place in the build sequence first, through the coordinator. Nothing here changes a skill.</p>
          </>
        )}
      </div>
    </DetailDrawer>
  )
}

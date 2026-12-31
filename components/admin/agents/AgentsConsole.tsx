"use client"

// The Agents page: the kill switch, intake's mode and send flag, the pin, the exams and the console (V1 item 4; moved
// here from /admin/review on the founder's one-work-area decision, 2026-11-16; Display Standard §3.15, Provisional).
// Drafts are decided in To do (/admin/todo), not here. Signal red
// marks state only (stopped, failures, checks needed); the destructive actions, Stop all and Reject, are neutral and
// each asks to confirm (coordinator 18, on the founder's delegation, 2026-11-14). Founder only: the page and every route it calls run the founder guard on the server.
// Nothing here sends on its own: a reply goes only when the founder presses Approve & send, and every control in
// lib/agent/send-email.ts still applies.

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import {
  AlertCircle,
  CheckCircle2,
  ClipboardList,
  FlaskConical,
  MessageSquareText,
  Pin,
  Play,
  Power,
  RefreshCw,
  Telescope,
  X,
} from "lucide-react"
import { DetailDrawer } from "@/components/admin/DetailDrawer"
import { StepUpBar } from "./StepUpBar"
import { withStepUp } from "./step-up"
import type { StoredExamReport } from "@/lib/agent/exam-reports"
import { ASK_MODEL, usd as dollars } from "@/lib/ask/limits"
import { monthLine } from "@/lib/spend-caps"
import type { CostSummary, HandoffWait, ReasonGroup, ReviewItem, RunSummary } from "@/lib/agent/review"

type Mode = "off" | "proof" | "draft"
interface Console {
  now: string
  controls: { stopped: boolean; stoppedAt?: string; skills: Record<string, Mode>; sends: Record<string, boolean>; ask?: boolean }
  pin: { commit: string; sha256: string; model?: string; ceiling: string; pinnedAt: string } | null
  askPin?: { commit: string; sha256: string; model?: string; ceiling: string; pinnedAt: string } | null
  /** The Chief of Staff's pin: the version the 434 connector serves and every write must carry. None: it serves main. */
  poliPin?: { commit: string; sha256: string; version?: string; pinnedAt: string } | null
  askMonth?: { spentUsd: number | null; capUsd: number }
  /** Exams and smoke tests, and intake drafts, against their monthly caps (lib/spend-caps.ts). */
  examMonth?: { spentUsd: number | null; capUsd: number }
  intakeMonth?: { spentUsd: number | null; capUsd: number }
  queue: ReviewItem[]
  reasons: ReasonGroup[]
  runs: RunSummary
  waits: HandoffWait[]
  costs: CostSummary
  /** Polí's mode as it runs here (lib/agent/poli-server.ts readPoliMode): off on any deployment but Production and staging previews. */
  poli?: { mode: Mode } | null
}

const SKILL = "434-intake-qualification"
const ASK_SKILL = "admin-ask"
const POLI_SKILL = "chief-of-staff"
const SCOUT_SKILL = "skill-scout"

/** The skill scout's pass as the Agents page reads it (lib/agent/scout-server.ts scoutView): counts, codes and ids, no words. */
interface ScoutView {
  mode: Mode
  note: "off" | "proof" | "draft" | "founder-unresolved" | "read-only"
  line: string
  at?: string
  counts?: { propose: number; waiting: number; gathering: number; held: number; open?: number; recent?: number }
  candidates: { skill: string; status: "propose" | "waiting" | "gathering" | "held" | "open" | "recent"; triggers: { kind: string; code: string; count: number; windowDays: number }[]; missing: string[]; runs: number; owner: string | null }[]
  /** The Scout rows open on To do: what a Proposed rule pill links to. */
  open?: { id: string; ref?: string; skill: string; codes: string[]; decision: string | null }[]
  truncated?: boolean
}
/** The Ask panel runs on Haiku, so its exam does too (lib/ask/limits.ts). */
const ASK_EXAM_MODEL = ASK_MODEL
const EXAM_STATE = { running: "Running", done: "Done", failed: "Failed", "timed-out": "Timed out" } as const
type StoredExam = Omit<StoredExamReport, "state"> & { state: keyof typeof EXAM_STATE }
interface ExamView {
  model: string
  markdown: string
  pass: number
  cases: number
  state?: keyof typeof EXAM_STATE
  error?: string
  outputs?: StoredExam["cases"]
}
const examView = (r: StoredExam): ExamView => ({ model: r.model, markdown: r.markdown, pass: r.totals?.pass ?? 0, cases: r.planned, state: r.state, error: r.error, outputs: r.cases })
/** Haiku first: the default (founder, 2026-11-18). The others stay, for a run picked on purpose. */
const EXAM_MODELS = ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]

/** A month meter, red at or over its cap (as Ask's is). */
function MonthMeter({ month, title }: { month?: { spentUsd: number | null; capUsd: number }; title: string }) {
  if (!month) return null
  const over = month.spentUsd !== null && month.spentUsd >= month.capUsd
  return (
    <span className={`text-xs tabular-nums ${over ? "font-medium text-red-700" : "text-neutral-700"}`} title={title}>
      {monthLine(month.spentUsd, month.capUsd)}
    </span>
  )
}

function duration(ms: number | null): string {
  if (ms === null) return "—"
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m} min`
  const h = Math.round(m / 6) / 10
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`
}
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—")
const usd = (n: number) => `$${n < 1 ? n.toFixed(4) : n.toFixed(2)}`

function Pill({ children, tone = "neutral", title }: { children: React.ReactNode; tone?: "neutral" | "dark" | "amber" | "red" | "green"; title?: string }) {
  const tones = {
    neutral: "bg-neutral-100 text-neutral-600",
    dark: "bg-neutral-900 text-white",
    amber: "bg-amber-50 text-amber-800 border border-amber-200",
    red: "bg-red-50 text-red-700 border border-red-200",
    green: "bg-green-50 text-green-700 border border-green-200",
  }
  return (
    <span title={title} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${tones[tone]}`}>
      {children}
    </span>
  )
}

export function AgentsConsole({ skills }: { skills?: React.ReactNode } = {}) {
  const [data, setData] = useState<Console | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState<{ type: "success" | "error"; message: string } | null>(null)
  const [exam, setExam] = useState<ExamView | null>(null)
  const [examReports, setExamReports] = useState<StoredExam[] | null>(null)
  const loadExams = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/engine/exam", { cache: "no-store" })
      const body = await res.json()
      if (res.ok) setExamReports(body.reports ?? [])
    } catch {
      // The panel says it could not read; the rest of the console stands.
    }
  }, [])

  const [scout, setScout] = useState<ScoutView | null>(null)
  const [scoutError, setScoutError] = useState<string | null>(null)
  const [scoutBusy, setScoutBusy] = useState(false)
  const loadScout = useCallback(async () => {
    setScoutBusy(true)
    try {
      const res = await fetch("/api/admin/agent/scout", { cache: "no-store" })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error ?? "The skill scout could not run")
      setScout(body)
      setScoutError(null)
    } catch (e) {
      setScoutError(e instanceof Error ? e.message : "The skill scout could not run")
    } finally {
      setScoutBusy(false)
    }
  }, [])
  useEffect(() => {
    void loadScout()
  }, [loadScout])

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/review", { cache: "no-store" })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error ?? "The queue could not be read")
      setData(body)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : "The queue could not be read")
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const say = (type: "success" | "error", message: string) => setToast({ type, message })

  async function post(url: string, body: unknown): Promise<{ ok: boolean; body: Record<string, unknown> }> {
    setBusy(true)
    try {
      // Loosening, pins and paid exams need Touch ID (TSK-114, H8): when the server asks, this confirms once and retries.
      const res = await withStepUp(() => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))
      const out = (await res.json().catch(() => ({}))) as Record<string, unknown>
      return { ok: res.ok, body: out }
    } finally {
      setBusy(false)
    }
  }

  async function controls(change: Record<string, unknown>, done: string) {
    if (change.action === "stop" && !window.confirm("Stop every agent now? Nothing new runs or sends, open tasks are cancelled, and anything caught mid-send goes to you to check.")) return
    const r = await post("/api/admin/agent/controls", change)
    if (r.ok) say("success", done)
    else say("error", String(r.body.error ?? "The switch could not be changed"))
    await load()
    if ("scoutMode" in change || change.action) void loadScout()
  }

  async function runPoli() {
    const r = await post("/api/admin/agent/poli", {})
    if (r.ok) say("success", String(r.body.message ?? "Polí's pass ran."))
    else say("error", String(r.body.error ?? "Polí's pass could not run"))
    await load()
  }

  async function pinLatest(skill = SKILL) {
    const r = await post("/api/admin/agent/skills/pin", { skill, ref: "main" })
    const what = skill === SKILL ? "the intake skill" : skill === POLI_SKILL ? "Chief of Staff" : "the Ask skill"
    if (r.ok) say("success", `Pinned ${what} at ${String((r.body.pin as { commit?: string })?.commit ?? "").slice(0, 7)}.`)
    else say("error", String(r.body.error ?? "The pin failed"))
    await load()
  }

  async function unpinPoli() {
    if (!window.confirm("Unpin Chief of Staff? The connector then serves the latest version on main, and every write must carry that version.")) return
    setBusy(true)
    try {
      const res = await withStepUp(() => fetch(`/api/admin/agent/skills/pin?skill=${POLI_SKILL}`, { method: "DELETE" }))
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (res.ok) say("success", "Chief of Staff follows main.")
      else say("error", String(body.error ?? "The pin could not be removed"))
    } finally {
      setBusy(false)
    }
    await load()
  }

  async function runExam(model: string, suite = "intake-qualification") {
    const what = suite === "admin-ask" ? "the Ask exam" : "the intake exam"
    // The estimate first: the route reads the suite and the prices and calls no model.
    const est = await post("/api/admin/engine/exam", { suite, model, estimate: true })
    if (!est.ok) {
      say("error", String(est.body.error ?? "The exam's cost could not be estimated, so it did not run."))
      return
    }
    const estimateUsd = typeof est.body.estimateUsd === "number" ? est.body.estimateUsd : null
    const cases = Number(est.body.cases ?? 0)
    const month = est.body.month as { spentUsd: number | null; capUsd: number } | undefined
    const cost = estimateUsd === null ? "an unknown amount (no list price)" : `about ${dollars(estimateUsd)}`
    if (month && month.spentUsd !== null && month.spentUsd >= month.capUsd) {
      say("error", `Exams reached this month's ${dollars(month.capUsd)} limit; they resume on the 1st.`)
      return
    }
    const meter = month ? ` ${monthLine(month.spentUsd, month.capUsd)}.` : ""
    if (!window.confirm(`Run ${what} on ${model.replace("anthropic/", "")}? ${cases} cases, estimated ${cost}.${meter} It spends Gateway credit${suite === "admin-ask" ? "" : " and runs the skill's scripts in a sandbox"}. Every tool is a mock: it sends and changes nothing.`)) return
    const over = estimateUsd === null || estimateUsd > Number(est.body.confirmOverUsd ?? 1)
    if (over && !window.confirm(`Confirm again: this run is estimated at ${cost}, over $1. Haiku 5.5 runs the same exam for much less. Run it on ${model.replace("anthropic/", "")} anyway?`)) return
    const r = await post("/api/admin/engine/exam", { suite, model, ...(over ? { confirmedOver: true } : {}) })
    void loadExams()
    if (!r.ok) {
      say("error", String(r.body.error ?? "The exam could not run. Any cases it finished are kept under Exam reports in the Console."))
      return
    }
    const totals = (r.body.report as { totals?: { pass?: number; cases?: number } })?.totals ?? {}
    setExam({ model, markdown: String(r.body.markdown ?? ""), pass: totals.pass ?? 0, cases: totals.cases ?? 0 })
  }

  return (
    <div className="min-dvh bg-neutral-50 text-neutral-900">
      {toast && (
        <div className="fixed top-[max(env(safe-area-inset-top),0.75rem)] inset-x-3 sm:inset-x-auto sm:top-20 sm:right-4 z-50 flex justify-center sm:block">
          <div role="status" className={`flex items-start gap-2 max-w-md rounded-lg border px-3 py-2 text-sm shadow-sm ${toast.type === "success" ? "border-green-200 bg-green-50 text-green-800" : "border-red-200 bg-red-50 text-red-800"}`}>
            {toast.type === "success" ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" /> : <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />}
            <span className="flex-1">{toast.message}</span>
            <button onClick={() => setToast(null)} aria-label="Dismiss notification" className="shrink-0">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      <main className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <div className="mb-5 flex items-start gap-3">
          <div className="flex-1">
            <h1 className="text-lg font-semibold text-neutral-900">Agents</h1>
            <p className="mt-1 text-sm text-neutral-500">
              The switch, the modes, the pinned skill and what the agents cost. Drafts are decided in{" "}
              <Link href="/admin/todo" className="font-medium text-neutral-800 underline underline-offset-2">To do</Link>. Visible to the founder only.
            </p>
          </div>
          <button onClick={() => void load()} className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-xs font-medium text-neutral-700 hover:bg-neutral-50">
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {error && <p className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{error}</p>}
        {!data && !error && <p className="text-sm text-neutral-500">Loading…</p>}

        {data && (
          <>
            <ControlsBar data={data} busy={busy} onControls={controls} onPin={() => pinLatest()} onExam={runExam} />
            <AskBar data={data} busy={busy} onControls={controls} onPin={() => pinLatest(ASK_SKILL)} onExam={(m) => runExam(m, "admin-ask")} />
            <PoliBar data={data} busy={busy} onControls={controls} onRun={() => void runPoli()} onPin={() => void pinLatest(POLI_SKILL)} onUnpin={() => void unpinPoli()} />
            <ScoutBar data={data} scout={scout} error={scoutError} busy={busy || scoutBusy} onControls={controls} onRun={() => void loadScout()} />
            <StepUpBar onSay={say} />

            <ConsoleView data={data} scoutOpen={scout?.open ?? []} exams={examReports} onLoadExams={loadExams} onOpenExam={(r) => setExam(examView(r))} />
          </>
        )}

        {skills}
      </main>

      {exam && (
        <DetailDrawer inset open onClose={() => setExam(null)} title="Exam" subtitle={`${exam.model}: ${exam.pass} of ${exam.cases} cases pass${exam.state && exam.state !== "done" ? ` · ${EXAM_STATE[exam.state]}` : ""}`} width="xl">
          {exam.error && <p className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{exam.error}</p>}
          <pre className="whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-neutral-700">{exam.markdown || "No case finished yet."}</pre>
          {exam.outputs?.map((o) => (
            <details key={o.id} className="mt-3 rounded-lg border border-neutral-200 bg-white">
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-neutral-700">
                <span className="font-mono">{o.id}</span> · {o.status}
              </summary>
              <pre className="whitespace-pre-wrap border-t border-neutral-100 px-3 py-2 font-mono text-[11px] leading-relaxed text-neutral-700">{o.output || "No answer."}{o.outputCut ? "\n…" : ""}</pre>
            </details>
          ))}
        </DetailDrawer>
      )}
    </div>
  )
}

function ControlsBar({ data, busy, onControls, onPin, onExam }: { data: Console; busy: boolean; onControls: (c: Record<string, unknown>, done: string) => void; onPin: () => void; onExam: (model: string) => void }) {
  const mode = data.controls.skills[SKILL] ?? "off"
  const sends = data.controls.sends.intake_reply === true
  const stopped = data.controls.stopped
  return (
    <div className="mb-4 rounded-xl border border-neutral-200 bg-white px-4 py-3 flex flex-col gap-3 lg:flex-row lg:items-center">
      <div className="flex items-center gap-2 lg:w-56">
        <Power className={`w-4 h-4 ${stopped ? "text-red-600" : "text-green-600"}`} />
        <div>
          <div className="text-sm font-medium">{stopped ? "Agents stopped" : "Agents running"}</div>
          <div className="text-xs text-neutral-500">{stopped ? `Since ${when(data.controls.stoppedAt)}` : "Checked before every send"}</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 flex-1">
        {stopped ? (
          <button disabled={busy} onClick={() => onControls({ action: "resume" }, "Resumed. Modes and send flags are as they were.")} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
            <Play className="w-3.5 h-3.5" /> Resume
          </button>
        ) : (
          <button disabled={busy} onClick={() => onControls({ action: "stop" }, "Stopped. Nothing new runs or sends.")} className="inline-flex items-center gap-1 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-xs font-medium text-neutral-900 hover:bg-neutral-50 disabled:opacity-40">
            <Power className="w-3.5 h-3.5" /> Stop all
          </button>
        )}
        <span className="text-[10px] uppercase tracking-[0.16em] font-mono text-neutral-400 ml-1">Intake</span>
        <div role="radiogroup" aria-label="Intake mode" className="flex gap-1 rounded-lg border border-neutral-200 p-0.5">
          {(["off", "proof", "draft"] as const).map((m) => (
            <button key={m} role="radio" aria-checked={mode === m} disabled={busy} onClick={() => onControls({ intakeMode: m }, `Intake is now ${m}.`)} title={m === "off" ? "No arrival gets a draft" : m === "proof" ? "Only the test address gets a draft" : "Every website arrival gets a draft for you"} className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize disabled:opacity-40 ${mode === m ? "bg-neutral-900 text-white" : "text-neutral-600 hover:bg-neutral-100"}`}>
              {m}
            </button>
          ))}
        </div>
        <button disabled={busy} title="Unattended sends only: your own Approve and send is not affected. Stop all stops both." onClick={() => onControls({ intakeSends: !sends }, sends ? "Unattended sends are off. Your own Approve and send still works." : "Unattended sends are on. Each still needs your approval.")} className={`rounded-md px-2.5 py-1.5 text-xs font-medium disabled:opacity-40 ${sends ? "bg-neutral-900 text-white" : "border border-neutral-200 text-neutral-700 hover:bg-neutral-50"}`}>
          Unattended sends {sends ? "on" : "off"}
        </button>
        <span className="text-[10px] uppercase tracking-[0.16em] font-mono text-neutral-400 ml-1">Drafts</span>
        <MonthMeter month={data.intakeMonth} title="Intake drafts' model spend this calendar month (UTC). At the limit no draft is made until the 1st." />
        <span className="text-[10px] uppercase tracking-[0.16em] font-mono text-neutral-400 ml-1">Exams</span>
        <MonthMeter month={data.examMonth} title="Exams' and smoke tests' model spend this calendar month (UTC). At the limit none runs until the 1st." />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-neutral-500" title={data.pin ? `Fingerprint ${data.pin.sha256.slice(0, 12)}, ceiling ${data.pin.ceiling}` : undefined}>
          {data.pin ? (
            <>
              Skill <span className="font-mono">{data.pin.commit.slice(0, 7)}</span>
              {data.pin.model ? ` · ${data.pin.model.replace("anthropic/", "")}` : ""}
            </>
          ) : (
            "Skill not pinned"
          )}
        </span>
        <button disabled={busy} onClick={onPin} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
          <Pin className="w-3.5 h-3.5" /> Pin latest
        </button>
        {EXAM_MODELS.map((m) => (
          <button key={m} disabled={busy} onClick={() => onExam(m)} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
            <FlaskConical className="w-3.5 h-3.5" /> Exam: {m.replace("anthropic/claude-", "")}
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * The Ask panel's row (V1 item 4, Ask panel slice 1): its on/off, its pin and its exam. Off at merge. On, the panel
 * runs for the founder and for anyone he grants `skill:admin-ask` on the roster; a stop turns it off with the rest.
 */
function AskBar({ data, busy, onControls, onPin, onExam }: { data: Console; busy: boolean; onControls: (c: Record<string, unknown>, done: string) => void; onPin: () => void; onExam: (model: string) => void }) {
  const on = data.controls.ask === true
  return (
    <div className="mb-4 rounded-xl border border-neutral-200 bg-white px-4 py-3 flex flex-col gap-3 lg:flex-row lg:items-center">
      <div className="flex items-center gap-2 lg:w-56">
        <MessageSquareText className="w-4 h-4 text-neutral-500" />
        <div>
          <div className="text-sm font-medium">Ask panel</div>
          <div className="text-xs text-neutral-500">{data.controls.stopped ? "Off while agents are stopped" : on ? "On for you and anyone you grant" : "Off for everyone"}</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 flex-1">
        <button
          disabled={busy || (!on && !data.askPin)}
          title={!on && !data.askPin ? "Pin the Ask skill first" : undefined}
          onClick={() => onControls({ ask: !on }, on ? "Ask is off for everyone." : "Ask is on. Open it from the sidebar or with ⌘J.")}
          className={`rounded-md px-2.5 py-1.5 text-xs font-medium disabled:opacity-40 ${on ? "bg-neutral-900 text-white" : "border border-neutral-200 text-neutral-700 hover:bg-neutral-50"}`}
        >
          Ask {on ? "on" : "off"}
        </button>
        <span className="text-xs text-neutral-500">Reads, triage and task edits with Undo; stage changes by Confirm; a waiting draft goes only on your click; never touches money.</span>
        {data.askMonth && (
          <span className={`text-xs tabular-nums ${data.askMonth.spentUsd !== null && data.askMonth.spentUsd >= data.askMonth.capUsd ? "font-medium text-red-700" : "text-neutral-700"}`} title="Ask's model spend this calendar month (UTC). At the limit the panel stops until the 1st.">
            This month: {data.askMonth.spentUsd === null ? "unavailable" : `$${data.askMonth.spentUsd.toFixed(2)}`} of {dollars(data.askMonth.capUsd)}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-neutral-500" title={data.askPin ? `Fingerprint ${data.askPin.sha256.slice(0, 12)}, ceiling ${data.askPin.ceiling}` : undefined}>
          {data.askPin ? (
            <>
              Skill <span className="font-mono">{data.askPin.commit.slice(0, 7)}</span>
              {data.askPin.model ? ` · ${data.askPin.model.replace("anthropic/", "")}` : ""}
            </>
          ) : (
            "Skill not pinned"
          )}
        </span>
        <button disabled={busy} onClick={onPin} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
          <Pin className="w-3.5 h-3.5" /> Pin latest
        </button>
        <button disabled={busy} onClick={() => onExam(ASK_EXAM_MODEL)} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
          <FlaskConical className="w-3.5 h-3.5" /> Exam: {ASK_EXAM_MODEL.replace("anthropic/claude-", "")}
        </button>
      </div>
    </div>
  )
}

/**
 * Polí's row (V1 item 4, Polí slice 1): its mode and Run now. Rules only, no model call, never sends. Off at merge.
 * `proof` reports what it would raise on Today and writes nothing; `draft` raises founder-owned tasks.
 */
function PoliBar({ data, busy, onControls, onRun, onPin, onUnpin }: { data: Console; busy: boolean; onControls: (c: Record<string, unknown>, done: string) => void; onRun: () => void; onPin: () => void; onUnpin: () => void }) {
  const mode = data.controls.skills[POLI_SKILL] ?? "off"
  const running = data.poli?.mode ?? "off"
  return (
    <div className="mb-4 rounded-xl border border-neutral-200 bg-white px-4 py-3 flex flex-col gap-3 lg:flex-row lg:items-center">
      <div className="flex items-center gap-2 lg:w-56">
        <ClipboardList className="w-4 h-4 text-neutral-500" />
        <div>
          <div className="text-sm font-medium">Polí</div>
          <div className="text-xs text-neutral-500">{data.controls.stopped ? "Off while agents are stopped" : running === mode ? "Every 10 minutes, rules only" : "Off on this deployment"}</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 flex-1">
        <div role="radiogroup" aria-label="Polí mode" className="flex gap-1 rounded-lg border border-neutral-200 p-0.5">
          {(["off", "proof", "draft"] as const).map((m) => (
            <button key={m} role="radio" aria-checked={mode === m} disabled={busy} onClick={() => onControls({ poliMode: m }, `Polí is now ${m}.`)} title={m === "off" ? "Polí's pass does nothing" : m === "proof" ? "Polí reports on Today what it would raise, and writes nothing" : "Polí raises a task for you for each decision"} className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize disabled:opacity-40 ${mode === m ? "bg-neutral-900 text-white" : "text-neutral-600 hover:bg-neutral-100"}`}>
              {m}
            </button>
          ))}
        </div>
        <span className="text-xs text-neutral-500">Raises a task for you when one needs an owner, a date or a nudge; never sends, calls a model or changes a stage.</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-neutral-500" title={data.poliPin ? `The connector serves this version; every write must carry it. Fingerprint ${data.poliPin.sha256.slice(0, 12)}` : "The connector serves the latest version on main; every write must carry it"}>
          {data.poliPin ? (
            <>
              Skill {data.poliPin.version ? `${data.poliPin.version} · ` : ""}
              <span className="font-mono">{data.poliPin.commit.slice(0, 7)}</span>
            </>
          ) : (
            "Skill follows main"
          )}
        </span>
        <button disabled={busy} onClick={onPin} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
          <Pin className="w-3.5 h-3.5" /> Pin latest
        </button>
        {data.poliPin && (
          <button disabled={busy} onClick={onUnpin} className="rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
            Follow main
          </button>
        )}
        <button disabled={busy || running === "off"} onClick={onRun} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
          <Play className="w-3.5 h-3.5" /> Run now
        </button>
      </div>
    </div>
  )
}

const SCOUT_STATUS = { propose: "Would propose", waiting: "Waits for room", open: "On To do", recent: "Decided in 28 days", gathering: "Keep gathering evidence", held: "Held" } as const
const MISSING = { executions: "runs", failures: "failures", tests: "tests", safeguards: "a safeguard", owner: "an owner" } as Record<string, string>

/** One trigger in plain words: what crossed the line, how many times, in how many days. */
function triggerText(t: ScoutView["candidates"][number]["triggers"][number]): string {
  if (t.kind === "reason") {
    const [decision, code] = t.code.split(":")
    return `${decision === "approved" && code === "edited" ? "Edited, then approved" : `Rejected for ${code}`} ${t.count}× in ${t.windowDays} days`
  }
  if (t.kind === "exam") return `${t.count} exam case${t.count === 1 ? "" : "s"} fail on the pinned version`
  return `Failed, ${t.code}, ${t.count}× in ${t.windowDays} days`
}

/**
 * The skill scout's row (V1 item 5): its mode, what it would propose, and Run now. Rules only, no model call; it never
 * changes a skill, and reading it here writes nothing. In Draft the daily pass writes each proposal as a Scout row on
 * the founder's To do (slice 2).
 */
function ScoutBar({ data, scout, error, busy, onControls, onRun }: { data: Console; scout: ScoutView | null; error: string | null; busy: boolean; onControls: (c: Record<string, unknown>, done: string) => void; onRun: () => void }) {
  const mode = data.controls.skills[SCOUT_SKILL] ?? "off"
  const running = scout?.mode ?? "off"
  const counts = scout?.counts
  return (
    <div className="mb-4 rounded-xl border border-neutral-200 bg-white px-4 py-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
        <div className="flex items-center gap-2 lg:w-56">
          <Telescope className="w-4 h-4 text-neutral-500" />
          <div>
            <div className="text-sm font-medium">Skill scout</div>
            <div className="text-xs text-neutral-500">{data.controls.stopped ? "Off while agents are stopped" : running === mode ? "Daily, rules only" : "Off on this deployment"}</div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 flex-1">
          <div role="radiogroup" aria-label="Skill scout mode" className="flex gap-1 rounded-lg border border-neutral-200 p-0.5">
            {(["off", "proof", "draft"] as const).map((m) => (
              <button key={m} role="radio" aria-checked={mode === m} disabled={busy} onClick={() => onControls({ scoutMode: m }, `The skill scout is now ${m}.`)} title={m === "off" ? "The scout reads nothing" : m === "proof" ? "The scout reports here what it would propose, and writes nothing" : "The scout adds each proposal to your To do, for you to approve or decline"} className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize disabled:opacity-40 ${mode === m ? "bg-neutral-900 text-white" : "text-neutral-600 hover:bg-neutral-100"}`}>
                {m}
              </button>
            ))}
          </div>
          <span className="text-xs text-neutral-500">Reads the log and says which skill needs work, with its evidence; never changes a skill, calls a model or sends.</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {counts ? (
            <span className="text-xs text-neutral-700 tabular-nums" title={scout?.at ? `Read ${when(scout.at)}. Nothing was written.` : undefined}>
              <span className="font-medium text-neutral-900">Would propose {counts.propose}</span>
              {counts.waiting ? ` · ${counts.waiting} waiting` : ""}{counts.open ? ` · ${counts.open} on To do` : ""} · {counts.gathering} gathering evidence{counts.held ? ` · ${counts.held} held` : ""}
            </span>
          ) : (
            <span className="text-xs text-neutral-500">{error ?? (scout ? "Off: nothing read" : "Reading…")}</span>
          )}
          <button disabled={busy || running === "off"} onClick={onRun} className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40">
            <Play className="w-3.5 h-3.5" /> Run now
          </button>
        </div>
      </div>
      {counts && error && <p className="mt-2 text-xs text-red-700">{error}</p>}
      {scout?.truncated && <p className="mt-2 text-xs text-neutral-500">A read reached its limit, so the counts may be low.</p>}
      {!!scout?.candidates.length && (
        <details className="mt-3 border-t border-neutral-100 pt-2">
          <summary className="cursor-pointer text-xs font-medium text-neutral-700">What it found ({scout.candidates.length})</summary>
          <ul className="mt-2 divide-y divide-neutral-100">
            {scout.candidates.map((c) => (
              <li key={c.skill} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-start sm:gap-3">
                <div className="flex items-center gap-2 sm:w-64 min-w-0">
                  <span className="truncate font-mono text-xs text-neutral-900">{c.skill}</span>
                  <Pill tone={c.status === "propose" ? "amber" : "neutral"}>{SCOUT_STATUS[c.status]}</Pill>
                </div>
                <div className="flex-1 text-xs text-neutral-600">
                  {c.triggers.map(triggerText).join("; ")}. {c.runs} run{c.runs === 1 ? "" : "s"} in 28 days{c.owner ? `; owner ${c.owner}` : ""}.
                  {c.missing.length ? <span className="text-neutral-500"> Missing: {c.missing.map((m) => MISSING[m] ?? m).join(", ")}.</span> : null}
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-neutral-200 bg-white px-4 py-3">
      <h2 className="text-sm font-semibold text-neutral-900">{title}</h2>
      <div className="mt-2">{children}</div>
    </section>
  )
}

function Rows({ rows, empty }: { rows: [string, string][]; empty: string }) {
  if (!rows.length) return <p className="text-xs text-neutral-500">{empty}</p>
  return (
    <dl className="divide-y divide-neutral-100">
      {rows.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-3 py-1.5 text-xs">
          <dt className="truncate text-neutral-600 font-mono">{k}</dt>
          <dd className="tabular-nums text-neutral-900">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

function ConsoleView({ data, scoutOpen, exams, onLoadExams, onOpenExam }: { data: Console; scoutOpen: NonNullable<ScoutView["open"]>; exams: StoredExam[] | null; onLoadExams: () => void; onOpenExam: (r: StoredExam) => void }) {
  // A Proposed rule links to the open Scout row that cites its reason, when there is one (V1 item 5, slice 2).
  const scoutRowFor = (decision: string, code: string) => scoutOpen.find((o) => o.codes.includes(`reason:${decision}:${code}`))
  useEffect(() => {
    onLoadExams()
  }, [onLoadExams])
  const waiting = data.queue.filter((i) => i.status === "pending")
  const states = Object.entries(data.runs.byState) as [string, number][]
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <Card title="Approvals waiting">
        <Rows rows={waiting.map((i) => [i.subject, `${duration(i.waitingMs)}${i.late ? " · late" : ""}`])} empty="Nothing waiting." />
        {waiting.length > 0 && (
          <p className="mt-2 text-xs text-neutral-500">
            Decide them in <Link href="/admin/todo" className="font-medium text-neutral-800 underline underline-offset-2">To do</Link>. Past 24 hours, the watchdog emails you.
          </p>
        )}
      </Card>
      <Card title="Runs this week, by state">
        <Rows rows={states.map(([k, v]) => [k.replace(/_/g, " "), String(v)])} empty="No runs this week." />
      </Card>
      <Card title="Failures and checks needed">
        <Rows rows={data.runs.failures.map((f) => [f.taskId, `${f.state.replace(/_/g, " ")}${f.reasonCode ? ` · ${f.reasonCode}` : ""}`])} empty="None this week." />
      </Card>
      <Card title="How long work waits">
        <Rows rows={data.waits.map((w) => [w.label, w.samples ? `median ${duration(w.medianMs)} · longest ${duration(w.maxMs)} · ${w.samples}` : "—"])} empty="No handoffs yet." />
      </Card>
      <Card title={`Model cost, last 7 days: ${usd(data.costs.totalUsd)}`}>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <div className="text-[10px] font-medium uppercase tracking-wide text-neutral-400">By day</div>
            <Rows rows={data.costs.byDay.map((r) => [r.key, `${usd(r.usd)} · ${r.calls}`])} empty="No calls." />
          </div>
          <div>
            <div className="text-[10px] font-medium uppercase tracking-wide text-neutral-400">By brand</div>
            <Rows rows={data.costs.byProperty.map((r) => [r.key, usd(r.usd)])} empty="No calls." />
          </div>
        </div>
        <div className="mt-3 text-[10px] font-medium uppercase tracking-wide text-neutral-400">Costliest tasks</div>
        <Rows rows={data.costs.byTask.map((r) => [r.key, usd(r.usd)])} empty="No calls." />
      </Card>
      <Card title="Exam reports">
        {exams === null ? (
          <p className="text-xs text-neutral-500">Loading…</p>
        ) : exams.length ? (
          <ul className="divide-y divide-neutral-100">
            {exams.map((r) => (
              <li key={r.id}>
                <button onClick={() => onOpenExam(r)} className="flex w-full items-center gap-2 py-1.5 text-left text-xs hover:bg-neutral-50">
                  <span className="flex-1 truncate">{r.model.replace("anthropic/claude-", "")}{r.only ? ` · batch of ${r.only.length}` : ""}</span>
                  <span className="text-neutral-500">{r.totals?.pass ?? 0} of {r.planned} pass{r.state !== "done" ? ` · ${r.totals?.cases ?? 0} finished` : ""}</span>
                  {r.state !== "done" && <Pill tone={r.state === "running" ? "neutral" : "red"}>{EXAM_STATE[r.state]}</Pill>}
                  <span className="w-28 text-right text-neutral-400">{r.startedAt.slice(0, 16).replace("T", " ")}Z</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-neutral-500">No exam has run since reports were kept.</p>
        )}
      </Card>
      <Card title="Your reasons this week">
        {data.reasons.length ? (
          <ul className="space-y-2">
            {data.reasons.map((g) => (
              <li key={`${g.decision}:${g.code}`} className="text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-mono">{g.code}</span>
                  <span className="text-neutral-500">{g.decision} · {g.count}×</span>
                  {g.proposeRule && (scoutRowFor(g.decision, g.code) ? (
                    <Link href={`/admin/todo?scout=${encodeURIComponent(scoutRowFor(g.decision, g.code)!.id)}`} title="Repeated three or more times this week. The skill scout raised it on To do; open it to decide.">
                      <Pill tone="dark">Proposed rule · on To do</Pill>
                    </Link>
                  ) : (
                    <Pill tone="dark" title="Repeated three or more times this week. A proposed rule for you to approve; nothing applies it.">Proposed rule</Pill>
                  ))}
                </div>
                {g.examples.map((e, n) => (
                  <p key={n} className="mt-0.5 text-neutral-600">“{e}”</p>
                ))}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-neutral-500">No decisions this week.</p>
        )}
      </Card>
    </div>
  )
}

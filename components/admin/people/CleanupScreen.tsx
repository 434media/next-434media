"use client"

// The Cleanup screen (TSK-117; the plan's section 4, with the founder's change of 2026-12-15: one counts line, one Move
// click). A plan is made by POST /api/admin/core/cleanup/plan, with the 434 inbox scan's two-way addresses; it moves
// nothing. Here the founder reads the plan's counts, clicks Move to the Lookup, and the screen runs its batches of 200
// until the run is done, then recounts. Any run can be undone the same way. An add plan (POST
// /api/admin/core/cleanup/add-plan) shows beside it, with its own Add to the CRM and Undo: each kind of plan has its own
// card, and neither replaces the other. Founder only (the page and every route).

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { AlertCircle, Archive, ArchiveRestore, ArrowLeft, CheckCircle2, RefreshCw, UserPlus } from "lucide-react"
import { countOf } from "@/lib/core-model/cleanup"
import type { AnyRun as Run, CleanupRunStatus as Status } from "@/lib/core-model/cleanup-server"

interface Totals {
  crm_people: number
  crm_organizations: number
  crm_old_people: number
  crm_old_organizations: number
  lookup_people: number
  lookup_organizations: number
}

const STATUS_LABEL: Record<Run["kind"], Record<Status, string>> = {
  move: {
    proposed: "Ready to move",
    superseded: "Replaced by a newer plan",
    running: "Moving",
    stopped: "Stopped",
    done: "Moved",
    undoing: "Undoing",
    undone: "Undone",
  },
  add: {
    proposed: "Ready to add",
    superseded: "Replaced by a newer plan",
    running: "Adding",
    stopped: "Stopped",
    done: "Added",
    undoing: "Undoing",
    undone: "Undone",
  },
}

const n = (x: number) => x.toLocaleString("en-US")
// Singular for one wherever a count is printed: "1 person", "2 people".
const people = (x: number) => countOf(x, "person", "people")
const organizations = (x: number) => countOf(x, "organization", "organizations")
const records = (x: number) => countOf(x, "record", "records")
function at(iso?: string): string {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
}

async function call<T>(url: string, method: "GET" | "POST" = "GET"): Promise<T> {
  const res = await fetch(url, { method, cache: "no-store" })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`)
  return json.data as T
}

type Action = "move" | "add" | "undo"

/** What the CRM should hold after a finished run, and what the recount found of the same records. */
function check(run: Run, totals: Totals) {
  const all = { people: totals.crm_people + totals.crm_old_people, organizations: totals.crm_organizations + totals.crm_old_organizations }
  if (run.kind === "add") {
    const { people, organizations } = run.counts.crm_before
    return { expected: { people: people + run.moved, organizations: organizations + (run.companies ?? 0) }, found: all }
  }
  // A plan that read the old lists counts those records too; one that did not is compared on the stored ones alone.
  const old = run.counts.old_lists
  return {
    expected: { people: run.counts.people.stay + (old?.people_stay ?? 0), organizations: run.counts.organizations.stay + (old?.organizations_stay ?? 0) },
    found: old ? all : { people: totals.crm_people, organizations: totals.crm_organizations },
  }
}

/** How far a run got, and what its Undo did. */
function progress(run: Run): string {
  if (run.kind === "move") {
    if (run.status === "proposed") return `${records(run.total)} to move, 200 at a time.`
    return `Moved ${n(run.moved)} of ${n(run.total)}${run.skipped ? `, ${n(run.skipped)} skipped (moved or merged by someone else)` : ""}${run.restored ? ` · ${n(run.restored)} restored by Undo` : ""}.`
  }
  if (!run.total) return "Nobody to add."
  if (run.status === "proposed") return `${people(run.total)} to add, 200 at a time.`
  return [
    `Added ${n(run.moved)} of ${people(run.total)}${run.companies ? `, with ${organizations(run.companies)}` : ""}${run.skipped ? `; ${n(run.skipped)} skipped (added, moved or merged since the plan)` : ""}`,
    run.restored ? `${records(run.restored)} put in the Removed list by Undo` : "",
    run.undo_skipped ? `${n(run.undo_skipped)} left alone by Undo (edited, moved or in use since)` : "",
  ]
    .filter(Boolean)
    .join(" · ")
    .concat(".")
}

export function CleanupScreen() {
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [totals, setTotals] = useState<Totals | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** A run's button, as `<run id>:<action>`, or the recount. */
  const [working, setWorking] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const stop = useRef(false)

  const load = useCallback(async () => {
    try {
      const data = await call<{ runs: Run[]; totals: Totals }>("/api/admin/core/cleanup")
      setRuns(data.runs)
      setTotals(data.totals)
      setError(null)
    } catch (e) {
      setRuns((r) => r ?? [])
      setError((e as Error).message)
    }
  }, [])
  useEffect(() => {
    void load()
    return () => {
      stop.current = true
    }
  }, [load])

  // Each kind's current run has a card, the newest first; everything else is an earlier run.
  const current = (["move", "add"] as const)
    .map((kind) => runs?.find((r) => r.kind === kind && r.status !== "superseded"))
    .filter((r): r is Run => !!r)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
  const earlier = (runs ?? []).filter((r) => !current.includes(r))

  /** Run batches until the run is done or a batch stops it. Each call handles at most 200 records. */
  const loop = async (run: Run, action: Action) => {
    const key = `${run.id}:${action}`
    if (confirming !== key) return setConfirming(key)
    setConfirming(null)
    setWorking(key)
    setNotice(null)
    setError(null)
    stop.current = false
    let left = 0
    try {
      for (;;) {
        const p = await call<{ run: Run; finished: boolean }>(`/api/admin/core/cleanup/${encodeURIComponent(run.id)}/${action}`, "POST")
        setRuns((cur) => (cur ?? []).map((r) => (r.id === p.run.id ? ({ ...r, ...p.run } as Run) : r)))
        if (p.run.error) throw new Error(p.run.error)
        if (p.run.kind === "add") left = p.run.undo_skipped ?? 0
        if (p.finished || stop.current) break
      }
      await load()
      setNotice(
        action !== "undo"
          ? `${action === "move" ? "Moved" : "Added"}. The counts below are read again from the CRM.`
          : run.kind === "move"
            ? "Undone. Every record this run moved is back in the CRM."
            : left
              ? `Undone. What this run added is in the Removed list, except ${records(left)} edited, moved or in use since.`
              : "Undone. Everything this run added is in the Removed list.",
      )
    } catch (e) {
      setError(`${(e as Error).message}. The run stopped where it was; click again to carry on from there.`)
      await load()
    } finally {
      setWorking(null)
    }
  }

  const recount = async () => {
    setWorking("recount")
    await load()
    setWorking(null)
  }

  // After a run, the CRM should hold what its plan said: expected against found, for the run that changed it last.
  const last = current.filter((r) => r.started_at).sort((a, b) => (b.undone_at ?? b.finished_at ?? b.started_at!).localeCompare(a.undone_at ?? a.finished_at ?? a.started_at!))[0]
  const checked = last?.status === "done" && totals ? check(last, totals) : null
  const same = checked && checked.expected.people === checked.found.people && checked.expected.organizations === checked.found.organizations

  return (
    <div className="min-dvh bg-neutral-50 text-neutral-900">
      <main className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <Link href="/admin/people?tab=lookup" className="inline-flex items-center gap-1 text-xs text-neutral-500 hover:text-neutral-800">
          <ArrowLeft className="w-3.5 h-3.5" /> People · Removed
        </Link>
        <h1 className="mt-2 text-lg font-semibold text-neutral-900">Cleanup</h1>
        <p className="mt-1 text-sm text-neutral-500">
          Moves the people and companies tied to nothing out of the CRM into the Removed list, and adds the people the CRM is missing.
          Nothing is deleted, and a run can be undone until it is closed.
        </p>

        {error && (
          <p className="mt-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {error}
          </p>
        )}
        {notice && (
          <p className="mt-4 flex items-start gap-2 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-800">
            <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {notice}
          </p>
        )}

        <section className="mt-5 rounded-xl border border-neutral-200 bg-white p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-neutral-900">Now</h2>
            <button
              disabled={working !== null}
              onClick={() => void recount()}
              className="inline-flex items-center gap-1.5 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${working === "recount" ? "animate-spin" : ""}`} /> Recount
            </button>
          </div>
          {totals ? (
            <p className="mt-2 text-sm text-neutral-700 tabular-nums">
              CRM: {people(totals.crm_people + totals.crm_old_people)}, {organizations(totals.crm_organizations + totals.crm_old_organizations)}
              {totals.crm_old_people + totals.crm_old_organizations > 0 &&
                ` (${n(totals.crm_old_people)} and ${n(totals.crm_old_organizations)} of them read from the old client, lead and form lists)`}
              . Removed: {people(totals.lookup_people)}, {organizations(totals.lookup_organizations)}.
            </p>
          ) : (
            <p className="mt-2 text-sm text-neutral-500">{runs === null ? "Reading…" : "Could not be read."}</p>
          )}
          {checked && last && (
            <p className={`mt-1 text-xs tabular-nums ${same ? "text-neutral-500" : "text-amber-800"}`}>
              {last.kind === "add" ? "After the add, the CRM should hold" : "The plan expected"} {people(checked.expected.people)} and{" "}
              {organizations(checked.expected.organizations)}
              {last.kind === "add" ? "" : " to stay"}; found {n(checked.found.people)} and {n(checked.found.organizations)}.
              {!same && " A difference means a record was added, restored or moved since the plan; explain it before the next step."}
            </p>
          )}
        </section>

        {current.length === 0 && (
          <section className="mt-4 rounded-xl border border-neutral-200 bg-white p-4 sm:p-5">
            <p className="text-sm text-neutral-500">
              {runs === null ? "Reading…" : "No plan yet. An agent makes one from the inbox scan; it shows here, and nothing changes until you click Move or Add."}
            </p>
          </section>
        )}
        {current.map((run) => (
          <RunCard
            key={run.id}
            run={run}
            busy={working !== null}
            working={working?.startsWith(`${run.id}:`) ? (working.slice(run.id.length + 1) as Action) : null}
            confirming={confirming?.startsWith(`${run.id}:`) ? (confirming.slice(run.id.length + 1) as Action) : null}
            onAct={(action) => void loop(run, action)}
            onCancel={() => setConfirming(null)}
          />
        ))}

        {earlier.length > 0 && (
          <section className="mt-4">
            <h2 className="mb-2 text-[10px] font-medium uppercase tracking-wider text-neutral-500">Earlier runs</h2>
            <ul className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 bg-white">
              {earlier.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-xs text-neutral-600 tabular-nums">
                  <span className="text-neutral-800">{at(r.created_at)}</span>
                  <span className="inline-flex items-center rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600">{STATUS_LABEL[r.kind][r.status]}</span>
                  <span>
                    {r.kind === "add" ? "Added" : "Moved"} {n(r.moved)} of {n(r.total)}
                    {r.restored ? ` · ${r.kind === "add" ? "undone" : "restored"} ${n(r.restored)}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
    </div>
  )
}

/** One plan: its counts line, how far it got, its button (Move or Add) and its Undo. */
function RunCard({ run, busy, working, confirming, onAct, onCancel }: { run: Run; busy: boolean; working: Action | null; confirming: Action | null; onAct: (action: Action) => void; onCancel: () => void }) {
  const add = run.kind === "add"
  const left = run.total - run.cursor
  const canGo = !run.closed_at && ["proposed", "running", "stopped"].includes(run.status) && (!add || run.total > 0)
  // An add that stopped may have made someone it had not counted yet.
  const canUndo = !run.closed_at && ["running", "stopped", "done", "undoing"].includes(run.status) && (run.moved > 0 || (add && run.status !== "done"))
  const inLookup = run.kind === "move" ? run.counts.already_in_lookup : null
  const from =
    run.kind === "add"
      ? `${countOf(run.inputs.people + run.inputs.restore_ids, "person", "people")} on the list`
      : run.inputs.two_way_emails
        ? countOf(run.inputs.two_way_emails, "inbox address", "inbox addresses")
        : "without the inbox scan"
  const Icon = add ? UserPlus : Archive
  return (
    <section className="mt-4 rounded-xl border border-neutral-200 bg-white p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-neutral-900">{add ? "Add plan" : "Move plan"}</h2>
        <span
          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${
            run.status === "stopped" ? "border border-red-200 bg-red-50 text-red-700" : run.status === "proposed" ? "bg-neutral-900 text-white" : "bg-neutral-100 text-neutral-600"
          }`}
        >
          {STATUS_LABEL[run.kind][run.status]}
        </span>
        <span className="text-xs text-neutral-500">
          Made {at(run.created_at)} · {from}
        </span>
      </div>
      <p className="mt-3 text-sm leading-relaxed text-neutral-800 tabular-nums">{run.line}</p>
      {inLookup && inLookup.people + inLookup.organizations > 0 && (
        <p className="mt-1 text-xs text-neutral-500 tabular-nums">
          Already in the Removed list, left as they are: {people(inLookup.people)}, {organizations(inLookup.organizations)}.
        </p>
      )}
      <p className="mt-3 text-xs text-neutral-500 tabular-nums">{progress(run)}</p>
      {run.error && run.status !== "done" && run.status !== "undone" && <p className="mt-1 text-xs text-red-700">Stopped: {run.error}</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        {canGo && (
          <button
            disabled={busy}
            onClick={() => onAct(run.kind)}
            className="inline-flex items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-2 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-40"
          >
            <Icon className="w-3.5 h-3.5" />
            {working === run.kind
              ? `${add ? "Adding" : "Moving"}… ${n(run.cursor)} of ${n(run.total)}`
              : confirming === run.kind
                ? `Confirm: ${add ? `add ${people(left)}` : `move ${records(left)}`}`
                : run.status === "proposed"
                  ? add
                    ? "Add to the CRM"
                    : "Move to the Removed list"
                  : `Carry on ${add ? "adding" : "moving"}`}
          </button>
        )}
        {canUndo && (
          <button
            disabled={busy}
            onClick={() => onAct("undo")}
            className="inline-flex items-center gap-1.5 rounded-md border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
          >
            <ArchiveRestore className="w-3.5 h-3.5" />
            {working === "undo" ? `Undoing… ${n(run.restored)} ${add ? "put in the Removed list" : "restored"}` : confirming === "undo" ? "Confirm: undo this run" : "Undo this run"}
          </button>
        )}
        {confirming && !busy && (
          <button onClick={onCancel} className="rounded-md px-3 py-2 text-xs font-medium text-neutral-500 hover:bg-neutral-100">
            Cancel
          </button>
        )}
      </div>
    </section>
  )
}

"use client"

// The Cleanup screen (TSK-117; the plan's section 4, with the founder's change of 2026-12-15: one counts line, one Move
// click). A plan is made by POST /api/admin/core/cleanup/plan, with the 434 inbox scan's two-way addresses; it moves
// nothing. Here the founder reads the plan's counts, clicks Move to the Lookup, and the screen runs its batches of 200
// until the run is done, then recounts. Any run can be undone the same way. Founder only (the page and every route).

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { AlertCircle, Archive, ArchiveRestore, ArrowLeft, CheckCircle2, RefreshCw } from "lucide-react"
import { countOf } from "@/lib/core-model/cleanup"

type Status = "proposed" | "superseded" | "running" | "stopped" | "done" | "undoing" | "undone"

interface Run {
  id: string
  status: Status
  created_at: string
  created_by: string
  counts: {
    people: { stored: number; stay: number; move: number }
    organizations: { stored: number; stay: number; move: number }
    already_in_lookup: { people: number; organizations: number }
    old_lists?: { people_stay: number; organizations_stay: number }
  }
  line: string
  inputs: { two_way_emails: number; two_way_domains: number }
  total: number
  cursor: number
  moved: number
  skipped: number
  restored: number
  batches: { at: string; by: string; action: "move" | "undo"; done: number; skipped: number; error?: string }[]
  started_at?: string
  finished_at?: string
  undone_at?: string
  error?: string
}

interface Totals {
  crm_people: number
  crm_organizations: number
  crm_old_people: number
  crm_old_organizations: number
  lookup_people: number
  lookup_organizations: number
}

const STATUS_LABEL: Record<Status, string> = {
  proposed: "Ready to move",
  superseded: "Replaced by a newer plan",
  running: "Moving",
  stopped: "Stopped",
  done: "Moved",
  undoing: "Undoing",
  undone: "Undone",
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

export function CleanupScreen() {
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [totals, setTotals] = useState<Totals | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState<"move" | "undo" | "recount" | null>(null)
  const [confirming, setConfirming] = useState<"move" | "undo" | null>(null)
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

  const run = runs?.find((r) => r.status !== "superseded") ?? null
  const earlier = (runs ?? []).filter((r) => r !== run)

  /** Run batches until the run is done or a batch stops it. Each call moves or restores at most 200 records. */
  const loop = async (action: "move" | "undo") => {
    if (!run) return
    if (confirming !== action) return setConfirming(action)
    setConfirming(null)
    setWorking(action)
    setNotice(null)
    setError(null)
    stop.current = false
    try {
      for (;;) {
        const p = await call<{ run: Run; finished: boolean }>(`/api/admin/core/cleanup/${encodeURIComponent(run.id)}/${action}`, "POST")
        setRuns((cur) => (cur ?? []).map((r) => (r.id === p.run.id ? { ...r, ...p.run } : r)))
        if (p.run.error) throw new Error(p.run.error)
        if (p.finished || stop.current) break
      }
      await load()
      setNotice(action === "move" ? "Moved. The counts below are read again from the CRM." : "Undone. Every record this run moved is back in the CRM.")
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

  const canMove = run && ["proposed", "running", "stopped"].includes(run.status)
  const canUndo = run && ["running", "stopped", "done", "undoing"].includes(run.status) && run.moved > 0
  // After a run is moved, the CRM should hold what the plan said stays: expected against found.
  // A plan that read the old lists counts those records too; one that did not is compared on the stored ones alone.
  const old = run?.counts.old_lists
  const expected =
    run && run.status === "done"
      ? { people: run.counts.people.stay + (old?.people_stay ?? 0), organizations: run.counts.organizations.stay + (old?.organizations_stay ?? 0) }
      : null
  const found = totals && {
    people: totals.crm_people + (old ? totals.crm_old_people : 0),
    organizations: totals.crm_organizations + (old ? totals.crm_old_organizations : 0),
  }

  return (
    <div className="min-dvh bg-neutral-50 text-neutral-900">
      <main className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <Link href="/admin/people?tab=lookup" className="inline-flex items-center gap-1 text-xs text-neutral-500 hover:text-neutral-800">
          <ArrowLeft className="w-3.5 h-3.5" /> People · Lookup
        </Link>
        <h1 className="mt-2 text-lg font-semibold text-neutral-900">Cleanup</h1>
        <p className="mt-1 text-sm text-neutral-500">
          Moves the people and companies tied to nothing out of the CRM into the Lookup. Nothing is deleted, and any run can be
          undone.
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
              . Lookup: {people(totals.lookup_people)}, {organizations(totals.lookup_organizations)}.
            </p>
          ) : (
            <p className="mt-2 text-sm text-neutral-500">{runs === null ? "Reading…" : "Could not be read."}</p>
          )}
          {expected && found && (
            <p className={`mt-1 text-xs tabular-nums ${expected.people === found.people && expected.organizations === found.organizations ? "text-neutral-500" : "text-amber-800"}`}>
              The plan expected {people(expected.people)} and {organizations(expected.organizations)} to stay; found{" "}
              {n(found.people)} and {n(found.organizations)}.
              {(expected.people !== found.people || expected.organizations !== found.organizations) &&
                " A difference means a record was added, restored or moved since the plan; explain it before the next step."}
            </p>
          )}
        </section>

        <section className="mt-4 rounded-xl border border-neutral-200 bg-white p-4 sm:p-5">
          {runs === null ? (
            <p className="text-sm text-neutral-500">Reading…</p>
          ) : !run ? (
            <p className="text-sm text-neutral-500">
              No plan yet. An agent makes one from the inbox scan; it shows here, and nothing moves until you click Move.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-neutral-900">The plan</h2>
                <span
                  className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    run.status === "stopped" ? "border border-red-200 bg-red-50 text-red-700" : run.status === "proposed" ? "bg-neutral-900 text-white" : "bg-neutral-100 text-neutral-600"
                  }`}
                >
                  {STATUS_LABEL[run.status]}
                </span>
                <span className="text-xs text-neutral-500">
                  Made {at(run.created_at)}
                  {run.inputs.two_way_emails ? ` · ${countOf(run.inputs.two_way_emails, "inbox address", "inbox addresses")}` : " · without the inbox scan"}
                </span>
              </div>
              <p className="mt-3 text-sm leading-relaxed text-neutral-800 tabular-nums">{run.line}</p>
              {run.counts.already_in_lookup.people + run.counts.already_in_lookup.organizations > 0 && (
                <p className="mt-1 text-xs text-neutral-500 tabular-nums">
                  Already in the Lookup, left as they are: {people(run.counts.already_in_lookup.people)},{" "}
                  {organizations(run.counts.already_in_lookup.organizations)}.
                </p>
              )}
              <p className="mt-3 text-xs text-neutral-500 tabular-nums">
                {run.status === "proposed"
                  ? `${records(run.total)} to move, 200 at a time.`
                  : `Moved ${n(run.moved)} of ${n(run.total)}${run.skipped ? `, ${n(run.skipped)} skipped (moved or merged by someone else)` : ""}${run.restored ? ` · ${n(run.restored)} restored by Undo` : ""}.`}
              </p>
              {run.error && run.status !== "done" && run.status !== "undone" && (
                <p className="mt-1 text-xs text-red-700">Stopped: {run.error}</p>
              )}
              <div className="mt-4 flex flex-wrap gap-2">
                {canMove && (
                  <button
                    disabled={working !== null}
                    onClick={() => void loop("move")}
                    className="inline-flex items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-2 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-40"
                  >
                    <Archive className="w-3.5 h-3.5" />
                    {working === "move"
                      ? `Moving… ${n(run.cursor)} of ${n(run.total)}`
                      : confirming === "move"
                        ? `Confirm: move ${records(run.total - run.cursor)}`
                        : run.status === "proposed"
                          ? "Move to the Lookup"
                          : "Carry on moving"}
                  </button>
                )}
                {canUndo && (
                  <button
                    disabled={working !== null}
                    onClick={() => void loop("undo")}
                    className="inline-flex items-center gap-1.5 rounded-md border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
                  >
                    <ArchiveRestore className="w-3.5 h-3.5" />
                    {working === "undo" ? `Undoing… ${n(run.restored)} restored` : confirming === "undo" ? "Confirm: undo this run" : "Undo this run"}
                  </button>
                )}
                {confirming && working === null && (
                  <button onClick={() => setConfirming(null)} className="rounded-md px-3 py-2 text-xs font-medium text-neutral-500 hover:bg-neutral-100">
                    Cancel
                  </button>
                )}
              </div>
            </>
          )}
        </section>

        {earlier.length > 0 && (
          <section className="mt-4">
            <h2 className="mb-2 text-[10px] font-medium uppercase tracking-wider text-neutral-500">Earlier runs</h2>
            <ul className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 bg-white">
              {earlier.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-xs text-neutral-600 tabular-nums">
                  <span className="text-neutral-800">{at(r.created_at)}</span>
                  <span className="inline-flex items-center rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600">{STATUS_LABEL[r.status]}</span>
                  <span>
                    Moved {n(r.moved)} of {n(r.total)}
                    {r.restored ? ` · restored ${n(r.restored)}` : ""}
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

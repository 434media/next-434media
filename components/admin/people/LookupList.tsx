"use client"

// The People page's Lookup tab (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The Lookup"): the people
// and companies moved out of the CRM, kept whole, under the same visibility rules (personal entries are the founder's
// alone). Searched on the server by name, email, phone or the phone's note; Restore puts a record back as it was. The
// founder also sees the way to the Cleanup screen. Nothing here is a source for outreach or lists.

import { useEffect, useState } from "react"
import Link from "next/link"
import { Archive, ArchiveRestore, Building2, Lock, ListFilter } from "lucide-react"
import type { LookupReason } from "@/types/core-model"

interface LookupMarkRow {
  at: string
  reason: LookupReason
  via: string
}
interface LookupPersonRow {
  id: string
  name: string
  emails: string[]
  phones: string[]
  relationship: "business" | "personal"
  phone_note?: string
  lookup: LookupMarkRow | null
}
interface LookupOrgRow {
  id: string
  name: string
  domain?: string
  lookup: LookupMarkRow | null
}
interface LookupData {
  people: LookupPersonRow[]
  organizations: LookupOrgRow[]
  matched: { people: number; organizations: number }
  total: { people: number; organizations: number }
}

/** Why a record is in the Lookup, in words. */
export const LOOKUP_REASON_LABEL: Record<LookupReason, string> = {
  "not-tied": "Tied to nothing",
  personal: "Personal",
  "phone-note": "Phone note",
  removed: "Taken out on request",
  marked: "Marked by hand",
}

/** On an inbox arrival whose sender is in the Lookup: it waits here, with Restore and Dismiss. */
export function LookupPill() {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600"
      title="This sender is in the Removed list. Restore them to save or promote the arrival, or dismiss it."
    >
      <Archive className="w-2.5 h-2.5" /> In the Removed list
    </span>
  )
}

function movedOn(iso?: string): string {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
}

const n = (x: number) => x.toLocaleString("en-US")

export function LookupList({
  query,
  founder,
  onCount,
  onToast,
  onRestored,
}: {
  query: string
  founder: boolean
  onCount: (count: number) => void
  onToast: (t: { type: "success" | "error"; message: string }) => void
  onRestored: () => void
}) {
  const [data, setData] = useState<LookupData | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const q = query.trim()

  useEffect(() => {
    let live = true
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/admin/core/lookup${q ? `?q=${encodeURIComponent(q)}` : ""}`, { cache: "no-store" })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`)
        if (!live) return
        setData(json.data as LookupData)
        onCount(json.data.total.people + json.data.total.organizations)
      } catch (e) {
        if (live) {
          setData({ people: [], organizations: [], matched: { people: 0, organizations: 0 }, total: { people: 0, organizations: 0 } })
          onToast({ type: "error", message: (e as Error).message })
        }
      }
    }, q ? 300 : 0)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [q, version, onCount, onToast])

  const restore = async (kind: "person" | "organization", id: string, name: string) => {
    setBusy(id)
    try {
      const res = await fetch("/api/admin/core/lookup/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, id }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || "The restore failed")
      onToast({ type: "success", message: `${name || "That record"} is back in the CRM, as it was.` })
      onRestored()
      setVersion((v) => v + 1)
    } catch (e) {
      onToast({ type: "error", message: (e as Error).message })
    } finally {
      setBusy(null)
    }
  }

  const restoreButton = (kind: "person" | "organization", id: string, name: string) => (
    <button
      disabled={busy === id}
      onClick={() => void restore(kind, id, name)}
      className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
    >
      <ArchiveRestore className="w-3.5 h-3.5" /> Restore
    </button>
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-neutral-500">
          Moved out of the CRM and kept whole. Nothing here is deleted, and nothing here is used for outreach or lists.
          Restore puts a record back as it was.
        </p>
        {founder && (
          <Link
            href="/admin/people/cleanup"
            className="inline-flex items-center gap-1.5 rounded-md border border-neutral-200 bg-white px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50"
          >
            <ListFilter className="w-3.5 h-3.5" /> Cleanup
          </Link>
        )}
      </div>

      {data === null ? (
        <Empty text="Loading…" />
      ) : data.total.people + data.total.organizations === 0 ? (
        <Empty text="The Removed list is empty." />
      ) : data.matched.people + data.matched.organizations === 0 ? (
        <Empty text="Nothing in the Removed list matches." />
      ) : (
        <>
          {data.matched.people > 0 && (
            <section>
              <h2 className="mb-2 text-[10px] font-medium uppercase tracking-wider text-neutral-500">
                People · {data.people.length < data.matched.people ? `${n(data.people.length)} of ${n(data.matched.people)}` : n(data.matched.people)}
              </h2>
              <ul className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 bg-white">
                {data.people.map((p) => (
                  <li key={p.id} className="flex flex-col md:flex-row md:items-center gap-3 px-4 py-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-neutral-900">{p.name || p.emails[0] || "Unnamed"}</span>
                        {p.relationship === "personal" && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600" title="Personal: seen by the founder only">
                            <Lock className="w-2.5 h-2.5" /> Personal
                          </span>
                        )}
                        {p.lookup && (
                          <span className="inline-flex items-center rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600">
                            {LOOKUP_REASON_LABEL[p.lookup.reason] ?? p.lookup.reason}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-xs text-neutral-500">{[...p.emails, ...p.phones].join(" · ") || "No email or phone"}</p>
                      {p.phone_note && <p className="mt-0.5 truncate text-xs text-neutral-500">Phone note: {p.phone_note}</p>}
                    </div>
                    <span className="text-xs text-neutral-500 md:w-28">{movedOn(p.lookup?.at)}</span>
                    {restoreButton("person", p.id, p.name)}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {data.matched.organizations > 0 && (
            <section>
              <h2 className="mb-2 text-[10px] font-medium uppercase tracking-wider text-neutral-500">
                Organizations ·{" "}
                {data.organizations.length < data.matched.organizations
                  ? `${n(data.organizations.length)} of ${n(data.matched.organizations)}`
                  : n(data.matched.organizations)}
              </h2>
              <ul className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 bg-white">
                {data.organizations.map((o) => (
                  <li key={o.id} className="flex flex-col md:flex-row md:items-center gap-3 px-4 py-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Building2 className="w-3.5 h-3.5 text-neutral-400" />
                        <span className="text-sm font-medium text-neutral-900">{o.name || o.domain || "Unnamed"}</span>
                        {o.lookup && (
                          <span className="inline-flex items-center rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600">
                            {LOOKUP_REASON_LABEL[o.lookup.reason] ?? o.lookup.reason}
                          </span>
                        )}
                      </div>
                      {o.domain && <p className="mt-0.5 truncate text-xs text-neutral-500">{o.domain}</p>}
                    </div>
                    <span className="text-xs text-neutral-500 md:w-28">{movedOn(o.lookup?.at)}</span>
                    {restoreButton("organization", o.id, o.name)}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  )
}

function Empty({ text }: { text: string }) {
  return <div className="rounded-xl border border-dashed border-neutral-300 bg-white px-6 py-12 text-center text-sm text-neutral-500">{text}</div>
}

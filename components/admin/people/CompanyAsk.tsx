"use client"

// "Which company?" (TSK-117; Display Standard 3.14, Provisional): asked once, right after the founder keeps a phone
// contact as business and the company rule found none (no work email, no card). He picks a company the CRM has, adds a
// new one, or says no company. The phone's own company field is shown as his note and is never filled in for him: that
// field is how the CRM once filled with companies that do not exist (lib/core-model/company-rule.ts). The contact is
// already saved when this opens, so closing it loses nothing; a company can be added later from the person's Edit.

import { useEffect, useMemo, useState } from "react"
import { Building2, Check, Plus } from "lucide-react"
import { DetailDrawer } from "@/components/admin/DetailDrawer"
import type { Organization, Person } from "@/types/core-model"

export interface CompanyQuestion {
  person: Person
  /** What he typed in the phone's company field, if anything. */
  phoneNote?: string
}

const SHOWN = 8
const fold = (s: string) => s.trim().toLowerCase()
/** The picked company: one the CRM has, or a new one under the name typed. */
type Pick = { id: string } | { create: true } | null

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json" }, cache: "no-store" })
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(body.error ?? "That did not save. Try again.")
  return body as T
}

export function CompanyAsk({
  question,
  onClose,
  onSaved,
}: {
  question: CompanyQuestion | null
  onClose: () => void
  onSaved: (message: string) => void
}) {
  // Keyed on the person, so a second question never opens with the first one's answer.
  return question ? (
    <Ask key={question.person.id} question={question} onClose={onClose} onSaved={onSaved} />
  ) : (
    <DetailDrawer open={false} onClose={onClose} title="">{null}</DetailDrawer>
  )
}

function Ask({ question, onClose, onSaved }: { question: CompanyQuestion; onClose: () => void; onSaved: (m: string) => void }) {
  const { person, phoneNote } = question
  const [orgs, setOrgs] = useState<Organization[] | null>(null)
  const [query, setQuery] = useState("")
  const [picked, setPicked] = useState<Pick>(null)
  const [website, setWebsite] = useState("")
  const [saving, setSaving] = useState(false)
  // Shown in the drawer: a toast would sit behind it.
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    call<{ data: Organization[] }>("/api/admin/core/organizations")
      .then((r) => live && setOrgs(r.data))
      // Never an empty list: that would offer a company the CRM already has as a new one.
      .catch(() => live && setError("The companies could not be read. Choose No company for now, and add it later from Edit."))
    return () => {
      live = false
    }
  }, [])

  const q = fold(query)
  const found = useMemo(
    () =>
      q
        ? (orgs ?? [])
            .filter((o) => fold(o.name).includes(q) || (o.domain ?? "").includes(q))
            .sort((a, b) => Number(fold(b.name).startsWith(q)) - Number(fold(a.name).startsWith(q)) || a.name.localeCompare(b.name))
        : [],
    [orgs, q],
  )
  const exact = found.some((o) => fold(o.name) === q)
  const creating = Boolean(picked && "create" in picked)

  const save = async () => {
    if (!picked) return
    setSaving(true)
    setError(null)
    try {
      // The person has no company link (the server asks only then), so one link is the whole set.
      const link = "id" in picked ? { organization_id: picked.id } : { create: { name: query.trim(), domain: website.trim() } }
      await call(`/api/admin/core/people/${encodeURIComponent(person.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ links: [{ ...link, role: "works_at", title: person.title ?? "" }] }),
      })
      const name = "id" in picked ? (orgs ?? []).find((o) => o.id === picked.id)?.name : query.trim()
      onSaved(`${person.name} is with ${name}.`)
    } catch (e) {
      setError((e as Error).message)
      setSaving(false)
    }
  }

  const row = (on: boolean) =>
    `flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm ${on ? "bg-neutral-900 text-white" : "text-neutral-800 hover:bg-neutral-50"}`

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={`Which company is ${person.name} with?`}
      subtitle="Saved to the CRM. No work email names one."
      width="md"
      footer={
        <div className="flex justify-end gap-2">
          <button onClick={onClose} disabled={saving} className="rounded-md px-3 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-100 disabled:opacity-40">
            No company
          </button>
          <button onClick={() => void save()} disabled={saving || !picked} className="rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-40">
            {saving ? "Saving…" : "Save company"}
          </button>
        </div>
      }
    >
      <div className="space-y-4 p-4 sm:p-5">
        {phoneNote && (
          <div>
            <div className="text-[10px] font-medium uppercase tracking-wide text-neutral-400">Your note on the phone</div>
            <p className="mt-0.5 text-sm text-neutral-800">{phoneNote}</p>
          </div>
        )}
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-neutral-600">Company</span>
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setPicked(null)
            }}
            placeholder="Type a company name"
            className="w-full rounded-lg border border-neutral-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-neutral-300"
          />
        </label>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        {q && orgs === null && !error && <p className="text-xs text-neutral-500">Loading…</p>}
        {q && orgs !== null && (
          <ul role="radiogroup" aria-label="Companies" className="divide-y divide-neutral-200 overflow-hidden rounded-xl border border-neutral-200 bg-white">
            {found.slice(0, SHOWN).map((o) => {
              const on = Boolean(picked && "id" in picked && picked.id === o.id)
              return (
                <li key={o.id}>
                  <button type="button" role="radio" aria-checked={on} onClick={() => setPicked({ id: o.id })} className={row(on)}>
                    <Building2 className="h-4 w-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{o.name}</span>
                    {o.domain && o.domain !== o.name && <span className={`text-xs ${on ? "text-neutral-300" : "text-neutral-500"}`}>{o.domain}</span>}
                    {on && <Check className="h-4 w-4 shrink-0" />}
                  </button>
                </li>
              )
            })}
            {!exact && (
              <li>
                <button type="button" role="radio" aria-checked={creating} onClick={() => setPicked({ create: true })} className={row(creating)}>
                  <Plus className="h-4 w-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">Add “{query.trim()}” as a new company</span>
                  {creating && <Check className="h-4 w-4 shrink-0" />}
                </button>
              </li>
            )}
          </ul>
        )}
        {found.length > SHOWN && <p className="text-xs text-neutral-500">Showing {SHOWN} of {found.length}. Keep typing to narrow it.</p>}
        {creating && (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-600">Website, if you know it</span>
            <input
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              placeholder="example.com"
              className="w-full rounded-lg border border-neutral-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-neutral-300"
            />
          </label>
        )}
      </div>
    </DetailDrawer>
  )
}

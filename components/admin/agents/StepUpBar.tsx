"use client"

// The Touch ID row on the Agents page (TSK-114, H8): which passkeys can confirm a step-up on this host, whether this
// session holds one, and the two buttons. In the control bar's style (Display Standard 3.15). The server decides
// everything; see lib/founder-step-up.ts.

import { useCallback, useEffect, useState } from "react"
import { Fingerprint } from "lucide-react"
import { STEP_UP_EVENT, confirmWithPasskey, registerPasskey } from "./step-up"

type Status = {
  host: string
  passkeys: { name: string; host: string; createdAt: string; lastUsedAt: string | null }[]
  stepUp: { active: boolean; expiresAt?: string; reason?: string }
}

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "never")
const time = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "")

export function StepUpBar({ onSay }: { onSay: (type: "success" | "error", message: string) => void }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Naming a new passkey happens in the page: window.prompt is not available in every browser (Electron has none).
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState("MacBook Air")

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/agent/step-up", { cache: "no-store" })
    const body = (await res.json().catch(() => ({}))) as Status & { error?: string }
    if (res.ok) {
      setStatus(body)
      setError(null)
    } else setError(body.error ?? "The Touch ID state could not be read")
  }, [])

  useEffect(() => {
    void load()
    // A confirmation made anywhere on the page (a switch, a pin, a send) shows here at once.
    const onStepUp = () => void load()
    window.addEventListener(STEP_UP_EVENT, onStepUp)
    return () => window.removeEventListener(STEP_UP_EVENT, onStepUp)
  }, [load])

  // When the window runs out, the row says so without a reload.
  const until = status?.stepUp.active ? status.stepUp.expiresAt : undefined
  useEffect(() => {
    if (!until) return
    const t = window.setTimeout(() => void load(), Math.max(0, Date.parse(until) - Date.now()) + 1000)
    return () => window.clearTimeout(t)
  }, [until, load])

  async function act(run: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) {
    setBusy(true)
    try {
      const r = await run()
      if (r.ok) onSay("success", done)
      else onSay("error", r.error)
    } finally {
      setBusy(false)
      await load()
    }
  }

  const here = status?.passkeys.filter((k) => k.host === status.host) ?? []
  const active = status?.stepUp.active === true
  return (
    <div className="mb-4 rounded-xl border border-neutral-200 bg-white px-4 py-3 flex flex-col gap-3 lg:flex-row lg:items-center">
      <div className="flex items-center gap-2 lg:w-56">
        <Fingerprint className={`w-4 h-4 ${active ? "text-green-600" : "text-neutral-500"}`} />
        <div>
          <div className="text-sm font-medium">Touch ID</div>
          <div className="text-xs text-neutral-500">{error ? "Could not be read" : !status ? "Loading…" : active ? `Confirmed until ${time(status.stepUp.expiresAt)}` : "Not confirmed in this session"}</div>
        </div>
      </div>
      <p className="flex-1 text-xs text-neutral-500">
        Needed to resume, raise a mode, turn sends or Ask on, pin a skill, run a paid exam, approve or send a draft,
        connect QuickBooks, send an email, publish a post, and change who has admin access. Only you are asked. One
        confirmation lasts 10 minutes. Stop all, every switch-off, deactivating someone and signing someone out never
        wait for it.
        {status && (
          <span className="block mt-1 text-neutral-700">
            {here.length === 0
              ? `No passkey on ${status.host} yet.`
              : here.map((k) => `${k.name} (added ${day(k.createdAt)}, last used ${day(k.lastUsedAt)})`).join(" · ")}
          </span>
        )}
      </p>
      <div className="flex gap-2">
        <button
          disabled={busy || here.length === 0}
          onClick={() => void act(confirmWithPasskey, "Confirmed for 10 minutes.")}
          className="rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
        >
          Confirm now
        </button>
        {naming ? (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              setNaming(false)
              void act(() => registerPasskey(name.trim() || "Passkey"), "Passkey added on this device.")
            }}
          >
            <input
              autoFocus
              aria-label="Name this passkey"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
              className="w-40 rounded-md border border-neutral-200 px-2 py-1 text-xs text-neutral-900"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
            >
              Create
            </button>
            <button type="button" onClick={() => setNaming(false)} className="px-1.5 py-1.5 text-xs text-neutral-500 hover:text-neutral-700">
              Cancel
            </button>
          </form>
        ) : (
          <button
            disabled={busy || !status}
            onClick={() => setNaming(true)}
            className="rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
          >
            Add a passkey
          </button>
        )}
      </div>
    </div>
  )
}

"use client"

// The Touch ID row on the Agents page (TSK-114, H8): which passkeys can confirm a step-up on this host, whether this
// session holds one, and the two buttons. In the control bar's style (Display Standard 3.15). The server decides
// everything; see lib/founder-step-up.ts.

import { useCallback, useEffect, useState } from "react"
import { Fingerprint } from "lucide-react"
import { confirmWithPasskey, registerPasskey } from "./step-up"

type Status = {
  host: string
  passkeys: { name: string; host: string; createdAt: string; lastUsedAt: string | null }[]
  stepUp: { active: boolean; expiresAt?: string }
}

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "never")
const time = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "")

export function StepUpBar({ onSay }: { onSay: (type: "success" | "error", message: string) => void }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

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
  }, [load])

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
        Needed to resume, raise a mode, turn sends or Ask on, pin a skill, run a paid exam, approve or send a draft, and
        connect QuickBooks. One confirmation lasts 10 minutes. Stop all and every switch-off never wait for it.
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
        <button
          disabled={busy || !status}
          onClick={() => {
            const name = window.prompt("Name this passkey, for example MacBook Air", "MacBook Air")
            if (name !== null) void act(() => registerPasskey(name), "Passkey added on this device.")
          }}
          className="rounded-md border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-40"
        >
          Add a passkey
        </button>
      </div>
    </div>
  )
}

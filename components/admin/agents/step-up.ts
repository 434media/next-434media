// The founder step-up in the browser (TSK-114, H8; lib/founder-step-up.ts): asks for Touch ID or Face ID with a
// passkey, and retries a request the server refused with `stepUp: "required"`. The server decides what needs it; this
// file only answers. Nothing here holds a secret: the passkey's private key never leaves his device.

const ROUTE = "/api/admin/agent/step-up"
/** Announced on the page when a confirmation opens a window, so the Touch ID row shows it (StepUpBar). */
export const STEP_UP_EVENT = "founder-step-up"

export type StepUpResult = { ok: true } | { ok: false; error: string }

const toB64u = (buf: ArrayBuffer): string => {
  let s = ""
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
const fromB64u = (s: string): Uint8Array<ArrayBuffer> => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4))
  const out = new Uint8Array(new ArrayBuffer(b.length))
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}

async function post(body: Record<string, unknown>): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const res = await fetch(ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

/**
 * What to tell him when the browser's passkey call fails, with the browser's own reason, so a failure can be told
 * apart: cancelled, timed out, the page not in focus, or a browser that cannot use passkeys here. It names the Agents
 * page, the only one with a Touch ID row: he may be on Settings, Leads, the Inbox, a brand or the calendar.
 */
export function passkeyError(e: unknown): string {
  const name = e instanceof Error || e instanceof DOMException ? e.name : ""
  const why = e instanceof Error || e instanceof DOMException ? e.message.trim().replace(/\.$/, "") : ""
  const detail = why ? ` (${why})` : name ? ` (${name})` : ""
  if (name === "NotAllowedError" || name === "AbortError")
    return `Touch ID did not finish${detail}. Click Confirm now in the Touch ID row on the Agents page, then try again.`
  if (name === "InvalidStateError") return `This device already has a passkey for this page${detail}.`
  return `This browser could not use a passkey here${detail}. Try Chrome or Safari.`
}

/** The answer a retried request gets when Touch ID was accepted but the request still came back asking for it. */
export const NOT_KEPT = "Touch ID was accepted, but the request still came back unconfirmed. Reload the page and try again; if it repeats, tell the build coordinator."

/** Asks for Touch ID with a passkey registered on this host, and opens a ten-minute window for this session. */
export async function confirmWithPasskey(): Promise<StepUpResult> {
  if (typeof window === "undefined" || !window.PublicKeyCredential) return { ok: false, error: "This browser has no passkey support" }
  const begin = await post({ step: "begin", purpose: "assert" })
  if (!begin.ok) return { ok: false, error: String(begin.body.error ?? "Touch ID could not start") }
  const { challengeId, challenge, rpId, credentialIds } = begin.body as { challengeId: string; challenge: string; rpId: string; credentialIds: string[] }
  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.get({
      publicKey: {
        challenge: fromB64u(challenge),
        rpId,
        allowCredentials: credentialIds.map((id) => ({ type: "public-key" as const, id: fromB64u(id) })),
        userVerification: "required",
        timeout: 120_000,
      },
    })) as PublicKeyCredential | null
  } catch (e) {
    return { ok: false, error: passkeyError(e) }
  }
  if (!cred) return { ok: false, error: "No passkey was chosen" }
  const r = cred.response as AuthenticatorAssertionResponse
  const done = await post({
    step: "assert",
    challengeId,
    credentialId: toB64u(cred.rawId),
    clientDataJSON: toB64u(r.clientDataJSON),
    authenticatorData: toB64u(r.authenticatorData),
    signature: toB64u(r.signature),
  })
  if (!done.ok) return { ok: false, error: String(done.body.error ?? "Touch ID was not accepted") }
  window.dispatchEvent(new CustomEvent(STEP_UP_EVENT))
  return { ok: true }
}

/** Registers a passkey on this device for this host. After the first, it asks for Touch ID with an existing one first. */
export async function registerPasskey(name: string): Promise<StepUpResult> {
  if (typeof window === "undefined" || !window.PublicKeyCredential) return { ok: false, error: "This browser has no passkey support" }
  let begin = await post({ step: "begin", purpose: "register" })
  if (!begin.ok && begin.body.stepUp === "required") {
    const confirmed = await confirmWithPasskey()
    if (!confirmed.ok) return confirmed
    begin = await post({ step: "begin", purpose: "register" })
  }
  if (!begin.ok) return { ok: false, error: String(begin.body.error ?? "Registration could not start") }
  const { challengeId, challenge, rpId, credentialIds, user } = begin.body as {
    challengeId: string
    challenge: string
    rpId: string
    credentialIds: string[]
    user: { id: string; name: string }
  }
  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        challenge: fromB64u(challenge),
        rp: { id: rpId, name: "434 Media admin" },
        user: { id: fromB64u(user.id), name: user.name, displayName: user.name },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        excludeCredentials: credentialIds.map((id) => ({ type: "public-key" as const, id: fromB64u(id) })),
        authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
        attestation: "none",
        timeout: 120_000,
      },
    })) as PublicKeyCredential | null
  } catch (e) {
    return { ok: false, error: passkeyError(e) }
  }
  if (!cred) return { ok: false, error: "No passkey was made" }
  const r = cred.response as AuthenticatorAttestationResponse
  const publicKey = r.getPublicKey?.()
  const authenticatorData = r.getAuthenticatorData?.()
  const alg = r.getPublicKeyAlgorithm?.()
  if (!publicKey || !authenticatorData || typeof alg !== "number") return { ok: false, error: "This browser cannot register a passkey here" }
  const done = await post({
    step: "register",
    challengeId,
    credentialId: toB64u(cred.rawId),
    clientDataJSON: toB64u(r.clientDataJSON),
    authenticatorData: toB64u(authenticatorData),
    publicKey: toB64u(publicKey),
    alg,
    name,
  })
  return done.ok ? { ok: true } : { ok: false, error: String(done.body.error ?? "The passkey was not registered") }
}

/**
 * Runs a request; when the server answers that Touch ID is needed (403 with `stepUp: "required"`), asks for it once
 * and runs the request again. Any other answer comes back as it was, so for anyone who is not the founder the request
 * goes out once and nothing changes: the server never asks them (requireStepUpIfFounder).
 */
export async function withStepUp(run: () => Promise<Response>): Promise<Response> {
  const res = await run()
  if (res.status !== 403) return res
  const body = (await res.clone().json().catch(() => null)) as { stepUp?: unknown } | null
  if (body?.stepUp !== "required") return res
  const confirmed = await confirmWithPasskey()
  if (!confirmed.ok) return new Response(JSON.stringify({ error: confirmed.error }), { status: 403, headers: { "content-type": "application/json" } })
  const again = await run()
  if (again.status !== 403) return again
  const still = (await again.clone().json().catch(() => null)) as { stepUp?: unknown } | null
  return still?.stepUp === "required" ? new Response(JSON.stringify({ error: NOT_KEPT }), { status: 403, headers: { "content-type": "application/json" } }) : again
}

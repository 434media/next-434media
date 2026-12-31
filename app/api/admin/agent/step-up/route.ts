import { createHash } from "node:crypto"
import { NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"

export const runtime = "nodejs"

/**
 * The founder step-up (TSK-114, H8; lib/founder-step-up.ts). Founder only.
 * GET  → his passkeys (name, host, dates) and whether this session holds a live step-up, and if not, why not.
 * POST { step: "begin", purpose: "assert" | "register" } → a single-use challenge, valid two minutes.
 * POST { step: "assert", challengeId, credentialId, clientDataJSON, authenticatorData, signature } → verifies the
 *      passkey and opens a ten-minute step-up for this session (an HttpOnly, SameSite=Strict cookie holding an opaque id).
 * POST { step: "register", challengeId, credentialId, clientDataJSON, authenticatorData, publicKey, alg, name } → adds
 *      a passkey. The first needs only the founder session, while none exists (on a preview: none on this host); each
 *      later one needs a live step-up.
 * A passkey works only on the host it was made on: one made on a preview does not work on 434media.com.
 */
const NO_STORE = { "cache-control": "private, no-store" }

export async function GET(req: Request) {
  const auth = await requireFounder("GET /api/admin/agent/step-up")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const [{ firestoreStepUpStore, founderContext, readStepUpCookie, relyingPartyOf }, { checkStepUp }] = await Promise.all([
    import("@/lib/founder-step-up-server"),
    import("@/lib/founder-step-up"),
  ])
  const founder = await founderContext("GET /api/admin/agent/step-up")
  if ("error" in founder) return NextResponse.json({ error: founder.error }, { status: founder.status })
  try {
    const store = firestoreStepUpStore()
    const rp = relyingPartyOf(req)
    const [keys, live] = await Promise.all([store.listPasskeys(founder.ctx.email), checkStepUp(store, await readStepUpCookie(), founder.ctx)])
    return NextResponse.json(
      {
        host: rp.rpId,
        passkeys: keys.map((k) => ({ name: k.name, host: k.rpId, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt })),
        // Why not, when not: "no step-up" means the browser sent no window id; the others are the record's state.
        stepUp: live.ok ? { active: true, expiresAt: live.expiresAt } : { active: false, reason: live.reason },
      },
      { headers: NO_STORE },
    )
  } catch (e) {
    console.error("[GET /api/admin/agent/step-up]", e)
    return NextResponse.json({ error: "The step-up could not be read" }, { status: 503 })
  }
}

export async function POST(req: Request) {
  const auth = await requireFounder("POST /api/admin/agent/step-up")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const [server, sup] = await Promise.all([import("@/lib/founder-step-up-server"), import("@/lib/founder-step-up")])
  const founder = await server.founderContext("POST /api/admin/agent/step-up")
  if ("error" in founder) return NextResponse.json({ error: founder.error }, { status: founder.status })
  const { ctx } = founder
  const store = server.firestoreStepUpStore()
  const rp = server.relyingPartyOf(req)
  // A Vercel preview (staging data, a new host per push): only a passkey on this host blocks a first one here.
  const preview = process.env.VERCEL_ENV === "preview"
  const refuse = (reason: string, status = 400) => {
    console.warn(`[POST /api/admin/agent/step-up] ${String(body.step)} refused: ${reason}`)
    return NextResponse.json({ error: reason }, { status, headers: NO_STORE })
  }
  try {
    if (body.step === "begin") {
      const purpose = body.purpose === "register" ? "register" : body.purpose === "assert" ? "assert" : null
      if (!purpose) return refuse("purpose is assert or register")
      const existing = await store.listPasskeys(ctx.email)
      if (purpose === "assert" && !existing.some((k) => k.rpId === rp.rpId)) return refuse("No passkey on this host yet: add one in the Touch ID row on the Agents page first", 409)
      if (purpose === "register" && sup.registrationNeedsStepUp(existing, rp.rpId, preview)) {
        const live = await sup.checkStepUp(store, await server.readStepUpCookie(), ctx)
        // Passkeys on other hosts count: otherwise a copied session cookie could register a "first" passkey on another
        // host serving this deployment and step up there.
        if (!live.ok && !existing.some((k) => k.rpId === rp.rpId)) {
          const hosts = [...new Set(existing.map((k) => k.rpId))].join(", ")
          return refuse(`Your passkey works on ${hosts}. Open the admin there; a first passkey on another host is not allowed.`, 409)
        }
        if (!live.ok) return NextResponse.json({ error: "Confirm with an existing passkey first", stepUp: sup.STEP_UP_REQUIRED }, { status: 403, headers: NO_STORE })
      }
      const c = await sup.beginChallenge(store, purpose, ctx)
      return NextResponse.json(
        {
          challengeId: c.challengeId,
          challenge: c.challenge,
          rpId: rp.rpId,
          credentialIds: purpose === "assert" ? existing.filter((k) => k.rpId === rp.rpId).map((k) => k.credentialId) : existing.map((k) => k.credentialId),
          // An opaque user handle, not the address: the passkey list on his device shows the name below.
          user: { id: sup.b64u(createHash("sha256").update(`434-founder|${ctx.email}`).digest().subarray(0, 16)), name: "434 Media founder" },
        },
        { headers: NO_STORE },
      )
    }

    const challengeId = typeof body.challengeId === "string" ? body.challengeId : ""
    const credentialId = typeof body.credentialId === "string" && /^[A-Za-z0-9_-]{16,1400}$/.test(body.credentialId) ? body.credentialId : ""
    const clientDataJSON = sup.fromB64u(body.clientDataJSON)
    const authenticatorData = sup.fromB64u(body.authenticatorData)
    if (!challengeId || !credentialId || !clientDataJSON || !authenticatorData) return refuse("challengeId, credentialId, clientDataJSON and authenticatorData are required")

    if (body.step === "assert") {
      const signature = sup.fromB64u(body.signature, 2048)
      if (!signature) return refuse("signature is required")
      const r = await sup.finishAssertion(store, challengeId, { credentialId, clientDataJSON, authenticatorData, signature }, rp, ctx)
      if (!r.ok) return refuse(r.reason, 403)
      await server.setStepUpCookie(r.token, r.expiresAt)
      console.warn(`[POST /api/admin/agent/step-up] step-up opened for ${ctx.email} until ${r.expiresAt}`)
      return NextResponse.json({ ok: true, expiresAt: r.expiresAt }, { headers: NO_STORE })
    }

    if (body.step === "register") {
      const publicKey = sup.fromB64u(body.publicKey, 4096)
      const alg = typeof body.alg === "number" ? body.alg : NaN
      if (!publicKey || !Number.isInteger(alg)) return refuse("publicKey and alg are required")
      const name = typeof body.name === "string" ? body.name.replace(/[^\p{L}\p{N} ._'-]/gu, "").trim() : ""
      const live = await sup.checkStepUp(store, await server.readStepUpCookie(), ctx)
      const r = await sup.finishRegistration(store, challengeId, { credentialId, clientDataJSON, authenticatorData, publicKey, alg, name }, rp, { ...ctx, steppedUp: live.ok, preview })
      if (!r.ok) return refuse(r.reason, 403)
      console.warn(`[POST /api/admin/agent/step-up] passkey "${r.passkey.name}" registered for ${ctx.email} on ${rp.rpId}`)
      return NextResponse.json({ ok: true, passkey: { name: r.passkey.name, host: r.passkey.rpId, createdAt: r.passkey.createdAt } }, { headers: NO_STORE })
    }

    return refuse("step is begin, assert or register")
  } catch (e) {
    console.error("[POST /api/admin/agent/step-up]", e)
    return NextResponse.json({ error: "The step-up could not be completed" }, { status: 503 })
  }
}

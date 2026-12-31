import { createHash } from "node:crypto"
import { cookies } from "next/headers"
import { CRM_COLLECTIONS } from "../types/crm-types"
import { FOUNDER_EMAIL_ENV, founderDecision, founderEmails, founderSettingHasBadEntry, founderSettingShape } from "./founder-guard"
import {
  STEP_UP_COOKIE,
  STEP_UP_REQUIRED,
  checkStepUp,
  ifFounder,
  needsStepUp,
  sessionKey,
  type Challenge,
  type FounderContext,
  type RelyingParty,
  type StepUpAction,
  type StepUpRecord,
  type StepUpStore,
  type StoredPasskey,
} from "./founder-step-up"
import type { User } from "./session-cookie"

/**
 * The founder step-up's server half (TSK-114, H8): the Firestore store, the cookie, and the two gates,
 * requireFounderStepUp (his own routes) and requireStepUpIfFounder (routes other people also use). The rules and the
 * cryptography are in lib/founder-step-up.ts. All three collections are server-only: the default database's
 * client rules deny every read and write (firestore/default.rules).
 */

const str = (v: unknown): string => (typeof v === "string" ? v : "")
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)
/** A passkey's document id: a hash of its credential id, which may be long. */
const passkeyDocId = (credentialId: string) => createHash("sha256").update(credentialId).digest("hex")

function normalizePasskey(raw: FirebaseFirestore.DocumentData | undefined): StoredPasskey | null {
  if (!raw || !str(raw.credential_id) || !str(raw.public_key)) return null
  return {
    credentialId: str(raw.credential_id),
    email: str(raw.email).toLowerCase(),
    publicKey: str(raw.public_key),
    alg: num(raw.alg),
    signCount: num(raw.sign_count),
    name: str(raw.name) || "Passkey",
    rpId: str(raw.rp_id),
    createdAt: str(raw.created_at),
    lastUsedAt: str(raw.last_used_at) || null,
  }
}

export function firestoreStepUpStore(): StepUpStore {
  const db = async () => (await import("./firebase-admin")).getDb()
  const passkeys = async () => (await db()).collection(CRM_COLLECTIONS.FOUNDER_PASSKEYS)
  const challenges = async () => (await db()).collection(CRM_COLLECTIONS.FOUNDER_STEP_UP_CHALLENGES)
  const stepUps = async () => (await db()).collection(CRM_COLLECTIONS.FOUNDER_STEP_UPS)
  return {
    async listPasskeys(email) {
      const snap = await (await passkeys()).where("email", "==", email.toLowerCase()).get()
      return snap.docs.map((d) => normalizePasskey(d.data())).filter((p): p is StoredPasskey => p !== null)
    },
    async getPasskey(credentialId) {
      return normalizePasskey((await (await passkeys()).doc(passkeyDocId(credentialId)).get()).data())
    },
    async addPasskey(p) {
      await (await passkeys()).doc(passkeyDocId(p.credentialId)).create({
        credential_id: p.credentialId,
        email: p.email,
        public_key: p.publicKey,
        alg: p.alg,
        sign_count: p.signCount,
        name: p.name,
        rp_id: p.rpId,
        created_at: p.createdAt,
        last_used_at: null,
      })
    },
    async recordUse(credentialId, from, to, at) {
      const ref = (await passkeys()).doc(passkeyDocId(credentialId))
      return (await db()).runTransaction(async (t) => {
        const cur = normalizePasskey((await t.get(ref)).data())
        if (!cur || cur.signCount !== from) return false
        t.update(ref, { sign_count: to, last_used_at: at })
        return true
      })
    },
    async putChallenge(c) {
      await (await challenges()).doc(c.id).create({ challenge: c.challenge, purpose: c.purpose, email: c.email, session_key: c.sessionKey, expires_at: c.expiresAt })
    },
    async takeChallenge(id) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return null
      const ref = (await challenges()).doc(id)
      return (await db()).runTransaction(async (t) => {
        const raw = (await t.get(ref)).data()
        if (!raw) return null
        t.delete(ref)
        const purpose = raw.purpose === "register" ? "register" : raw.purpose === "assert" ? "assert" : null
        if (!purpose) return null
        return { id, challenge: str(raw.challenge), purpose, email: str(raw.email), sessionKey: str(raw.session_key), expiresAt: str(raw.expires_at) } satisfies Challenge
      })
    },
    async putStepUp(r) {
      await (await stepUps()).doc(r.id).create({ email: r.email, session_key: r.sessionKey, credential_id: r.credentialId, created_at: r.createdAt, expires_at: r.expiresAt })
    },
    async getStepUp(id) {
      const raw = (await (await stepUps()).doc(id).get()).data()
      if (!raw) return null
      return { id, email: str(raw.email), sessionKey: str(raw.session_key), credentialId: str(raw.credential_id), createdAt: str(raw.created_at), expiresAt: str(raw.expires_at) } satisfies StepUpRecord
    },
  }
}

/** The page's origin and host, from the request itself: a passkey is bound to the host it was made on. */
export function relyingPartyOf(req: Request): RelyingParty {
  const url = new URL(req.url)
  return { origin: url.origin, rpId: url.hostname }
}

type Denied = { error: string; status: 401 | 403 | 503; stepUp?: typeof STEP_UP_REQUIRED }

/** The founder's session as every guard reads it, with what binds a step-up to it. */
export async function founderContext(where: string): Promise<{ ctx: FounderContext } | Denied> {
  const { getSessionWithExpiry } = await import("./auth")
  const s = await getSessionWithExpiry()
  const decision = founderDecision(s?.user ?? null, founderEmails())
  if (!decision.allowed) {
    console.warn(`[founder-step-up] ${where}: not the founder (${decision.reason})`)
    return { error: decision.error, status: decision.status }
  }
  const key = sessionKey(s!.user.email, s!.expiresAt)
  if (!key) return { error: "Sign in again, then confirm with Touch ID", status: 403 }
  return { ctx: { email: s!.user.email.toLowerCase(), sessionKey: key, now: new Date() } }
}

export async function readStepUpCookie(): Promise<string | undefined> {
  return (await cookies()).get(STEP_UP_COOKIE)?.value
}

export async function setStepUpCookie(token: string, expiresAt: string): Promise<void> {
  ;(await cookies()).set(STEP_UP_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/api/admin",
    maxAge: Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)),
  })
}

/**
 * The step-up gate, called after requireFounder in a handler that loosens, spends, sends or connects money. An action
 * not in STEP_UP passes. Otherwise the session must hold a live step-up; a 403 carrying `stepUp: "required"` tells the
 * page to ask for Touch ID and retry. A store that cannot be read refuses (fails closed). It answers 403 to everyone who
 * is not the founder, so a route other people also use takes requireStepUpIfFounder instead.
 */
export async function requireFounderStepUp(action: StepUpAction, where: string, store: StepUpStore = firestoreStepUpStore()): Promise<{ ok: true } | Denied> {
  if (!needsStepUp(action)) return { ok: true }
  const founder = await founderContext(where)
  if ("error" in founder) return founder
  try {
    const live = await checkStepUp(store, await readStepUpCookie(), founder.ctx)
    if (live.ok) return { ok: true }
    console.warn(`[founder-step-up] ${where}: ${action} needs a step-up (${live.reason})`)
    return { error: "Confirm with Touch ID first", status: 403, stepUp: STEP_UP_REQUIRED }
  } catch (e) {
    console.error(`[founder-step-up] ${where}: the step-up could not be read; refusing`, e)
    return { error: "The step-up could not be checked; nothing was changed", status: 503 }
  }
}

/**
 * The step-up gate on a route other people also use: changing admin access, sending email, publishing (founder,
 * 2026-12-30, "only mine"). Call it after the route's own gate, with the session that gate admitted, before anything is
 * read or written for the action. Someone else passes on that session alone: no second session read, no store read, so
 * nothing here can refuse them. The founder needs a live step-up, exactly as in requireFounderStepUp.
 */
export async function requireStepUpIfFounder(action: StepUpAction, where: string, session: User | null, store?: StepUpStore): Promise<{ ok: true } | Denied> {
  if (!needsStepUp(action)) return { ok: true }
  const who = ifFounder(session, founderEmails())
  if (who.kind === "pass") {
    if (who.why === "not_configured") console.error(`[founder-step-up] ${where}: ${FOUNDER_EMAIL_ENV} holds no address (${founderSettingShape()}); ${action} went ahead without asking anyone for Touch ID`)
    else if (founderSettingHasBadEntry()) console.error(`[founder-step-up] ${where}: ${FOUNDER_EMAIL_ENV} holds an entry that is not an address (${founderSettingShape()}); if it is meant as the founder's, he is not asked for Touch ID`)
    return { ok: true }
  }
  if (who.kind === "refuse") {
    console.warn(`[founder-step-up] ${where}: ${action} refused (${who.why})`)
    return { error: who.error, status: who.status }
  }
  return requireFounderStepUp(action, where, store ?? firestoreStepUpStore())
}

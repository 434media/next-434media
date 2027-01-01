import { createHash, createPublicKey, randomBytes, verify as verifySignature, type KeyObject } from "node:crypto"
import type { SkillMode } from "./agent/controls"
import { founderDecision } from "./founder-guard"
import type { User } from "./session-cookie"

/**
 * The founder step-up (TSK-114, H8; C54's decisions Q1 and Q2, 2026-12-14). A founder session alone no longer loosens
 * a limit, spends, sends or connects money: the founder also confirms with a passkey on his own device (Touch ID or
 * Face ID, W3C WebAuthn Level 2 with user verification). A signed-in browser is not enough, so an agent driving his
 * browser, or anyone holding a copy of his session cookie, cannot do these things alone.
 *
 * - A confirmation opens a 10-minute window, so a batch of sends needs one Touch ID.
 * - Tightening never waits: Stop all, a mode down, sends off and Ask off stay one click. On the team's admin access,
 *   sign out everywhere and a deactivation do not wait either.
 * - Two gates (lib/founder-step-up-server.ts). requireFounderStepUp is for the founder's own routes and refuses everyone
 *   else. requireStepUpIfFounder is for routes other people also use (admin access, email, publishing; founder,
 *   2026-12-30: "only mine"): it asks only his session, and everyone else keeps the gate the route already has.
 * - No new secret. The window is a server-side record (`founder_step_ups`) keyed to the session and holding its expiry;
 *   the cookie carries only an opaque random id, and the store keeps only that id's SHA-256. A cookie from another
 *   session, an expired record or an unknown id is refused.
 * - Verification uses Node's crypto with no new dependency: ES256 (-7) and RS256 (-257), checked over type, challenge,
 *   origin, the rpId hash, the user-present and user-verified flags, the signature over
 *   `authenticatorData || SHA-256(clientDataJSON)`, and the sign count.
 * - A passkey is bound to the host it was made on (its rpId). One made on a preview does not work on 434media.com.
 * - Registration: the first passkey needs only the founder session, and only while none exists. Each later one needs a
 *   live step-up from an existing passkey. Attestation is "none": the first registration trusts the founder session, so
 *   he registers on production right after merge, and the Agents page lists every passkey with its date. On production a
 *   passkey on any host counts; on a preview (staging data, a new host on every push) only one on the same host does
 *   (registrationNeedsStepUp).
 *
 * This file is pure (crypto and decisions); lib/founder-step-up-server.ts holds Firestore, the cookie and the guard.
 */

// ── What needs a step-up ────────────────────────────────────────────────────────────────────────────────────────────

export type StepUpAction = "agents-loosen" | "skill-pin" | "exam-spend" | "quickbooks-connect" | "send" | "team-access" | "publish" | "contacts-delete"

/** The actions that need a step-up. Each guarded route names its action; one not listed here passes. */
export const STEP_UP: ReadonlySet<StepUpAction> = new Set<StepUpAction>([
  "agents-loosen", // the Agents switch: resume, a mode up, sends on, Ask on. Stop and every tightening stay one click.
  "skill-pin", // a skill pinned to a new version, or a pin removed (the skill then runs main live)
  "exam-spend", // a live exam run, which spends Gateway credit; an estimate does not
  "quickbooks-connect", // connecting money data
  "send", // Q2 (C54, 2026-12-14): sending a draft (To do, Ask); since 2026-12-30 his other email too. Delete to take sends out.
  "team-access", // his change to who has admin access: a member added or deleted, a role or address, a reactivation
  "publish", // his publish of a post to Instagram or Facebook, and the Facebook recovery that posts again
  "contacts-delete", // deleting the phone's contacts from the CRM for good (TSK-217); the dry run does not wait
])

export const needsStepUp = (action: StepUpAction): boolean => STEP_UP.has(action)

export const STEP_UP_WINDOW_MS = 10 * 60 * 1000
export const CHALLENGE_TTL_MS = 2 * 60 * 1000
export const STEP_UP_COOKIE = "founder_step_up"
/** The answer's marker: a 403 carrying it means "confirm with Touch ID, then retry" (components/admin/agents/step-up.ts). */
export const STEP_UP_REQUIRED = "required"

export interface ControlsView {
  intakeMode: SkillMode
  poliMode: SkillMode
  scoutMode: SkillMode
  intakeSends: boolean
  ask: boolean
}
export interface ControlsChange {
  resume?: boolean
  intakeMode?: SkillMode
  poliMode?: SkillMode
  scoutMode?: SkillMode
  intakeSends?: boolean
  ask?: boolean
}
const RANK: Record<SkillMode, number> = { off: 0, proof: 1, draft: 2 }

/**
 * Whether a change to the Agents switch loosens it: a resume, a mode moving up, sends on, or Ask on. When the switch as
 * stored cannot be read (`before` null), every change counts as loosening, so the read failing never skips the step-up.
 */
export function controlsChangeLoosens(before: ControlsView | null, change: ControlsChange): boolean {
  if (change.resume) return true
  const up = (to: SkillMode | undefined, from: SkillMode | undefined) => to !== undefined && (from === undefined || RANK[to] > RANK[from])
  if (before === null) return Object.values(change).some((v) => v !== undefined && v !== false && v !== "off")
  return (
    up(change.intakeMode, before.intakeMode) ||
    up(change.poliMode, before.poliMode) ||
    up(change.scoutMode, before.scoutMode) ||
    (change.intakeSends === true && !before.intakeSends) ||
    (change.ask === true && !before.ask)
  )
}

/** What requireStepUpIfFounder does with the session a route's own gate has already admitted. */
export type IfFounder =
  | { kind: "pass"; why: "someone_else" | "not_configured" }
  | { kind: "step-up" }
  | { kind: "refuse"; status: 401 | 403; error: string; why: "no_session" | "unverified" }

/**
 * Whose session it is, on a route other people also use. Someone else passes untouched. The founder confirms. His address
 * on a sign-in that did not verify it is refused, never taken for someone else. With no founder configured nobody can be
 * recognised as him: everyone passes, since refusing would stop the whole team, and the caller logs it as an error.
 */
export function ifFounder(session: User | null, founders: string[]): IfFounder {
  const d = founderDecision(session, founders)
  if (d.allowed) return { kind: "step-up" }
  switch (d.reason) {
    case "not_founder":
      return { kind: "pass", why: "someone_else" }
    case "not_configured":
      return { kind: "pass", why: "not_configured" }
    case "no_session":
      return { kind: "refuse", status: 401, error: d.error, why: "no_session" }
    case "unverified":
      return { kind: "refuse", status: 403, error: "This sign-in did not verify your address, so nothing was done. Sign in again, then retry.", why: "unverified" }
  }
}

/**
 * Whether an edit to a team member's record (PATCH /api/admin/team-members) changes who has admin access: a role, an
 * address, or a reactivation. Read from the request alone, so a field sent back unchanged counts too. Any `isActive` but
 * `false` lets the person sign in (decideRosterSignIn, lib/auth.ts), so only `false` is a deactivation. Sign out
 * everywhere never waits: the route does that and nothing else, whatever else the body carries, so the exemption needs
 * the same `=== true` the route tests.
 */
export function teamEditNeedsStepUp(edit: { signOutEverywhere?: unknown; role?: unknown; email?: unknown; isActive?: unknown }): boolean {
  if (edit.signOutEverywhere === true) return false
  return edit.role !== undefined || edit.email !== undefined || (edit.isActive !== undefined && edit.isActive !== false)
}

// ── Encoding ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url")
export function fromB64u(s: unknown, max = 16_384): Buffer | null {
  if (typeof s !== "string" || !s || s.length > max || !/^[A-Za-z0-9_-]+$/.test(s)) return null
  return Buffer.from(s, "base64url")
}
const sha256 = (b: Buffer | string): Buffer => createHash("sha256").update(b).digest()
export const newSecret = (): string => b64u(randomBytes(32))
/** The store keeps a hash of the cookie's id, never the id: a copy of the store does not hand out a live step-up. */
export const stepUpRecordId = (token: string): string => sha256(`founder-step-up|${token}`).toString("hex")

/** What binds a record to one session: the address and the signed expiry, which each sign-in sets afresh. */
export function sessionKey(email: string, expiresAt: Date | null): string | null {
  if (!expiresAt || Number.isNaN(expiresAt.getTime())) return null
  return sha256(`founder-session|${email.trim().toLowerCase()}|${expiresAt.toISOString()}`).toString("hex")
}

// ── WebAuthn checks ─────────────────────────────────────────────────────────────────────────────────────────────────

export const ALGORITHMS = { ES256: -7, RS256: -257 } as const
export type Algorithm = (typeof ALGORITHMS)[keyof typeof ALGORITHMS]
const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40

export interface RelyingParty {
  /** The page's origin, e.g. https://434media.com. */
  origin: string
  /** The host the passkey is bound to, e.g. 434media.com. */
  rpId: string
}

export type Refusal = { ok: false; reason: string }

/** The client data a browser signed: its type, our challenge, and the origin it ran on. */
export function checkClientData(raw: Buffer, type: "webauthn.get" | "webauthn.create", challenge: string, rp: RelyingParty): { ok: true } | Refusal {
  let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown }
  try {
    data = JSON.parse(raw.toString("utf8"))
  } catch {
    return { ok: false, reason: "client data unreadable" }
  }
  if (data.type !== type) return { ok: false, reason: "wrong ceremony type" }
  if (typeof data.challenge !== "string" || data.challenge !== challenge) return { ok: false, reason: "wrong challenge" }
  if (data.origin !== rp.origin) return { ok: false, reason: "wrong origin" }
  if (data.crossOrigin === true) return { ok: false, reason: "cross-origin" }
  return { ok: true }
}

export interface AuthData {
  rpIdHash: Buffer
  flags: number
  signCount: number
  credentialId: Buffer | null
}

export function parseAuthData(b: Buffer): AuthData | null {
  if (b.length < 37) return null
  const flags = b[32]
  let credentialId: Buffer | null = null
  if (flags & FLAG_AT) {
    if (b.length < 55) return null
    const len = b.readUInt16BE(53)
    if (b.length < 55 + len) return null
    credentialId = b.subarray(55, 55 + len)
  }
  return { rpIdHash: b.subarray(0, 32), flags, signCount: b.readUInt32BE(33), credentialId }
}

function checkAuthData(a: AuthData | null, rp: RelyingParty): { ok: true; a: AuthData } | Refusal {
  if (!a) return { ok: false, reason: "authenticator data unreadable" }
  if (!a.rpIdHash.equals(sha256(rp.rpId))) return { ok: false, reason: "wrong rpId" }
  if (!(a.flags & FLAG_UP)) return { ok: false, reason: "user not present" }
  if (!(a.flags & FLAG_UV)) return { ok: false, reason: "user not verified" }
  return { ok: true, a }
}

/** The public key as stored, checked against its algorithm: P-256 for ES256, RSA of 2048 bits or more for RS256. */
export function publicKeyFor(spki: Buffer, alg: number): KeyObject | null {
  try {
    const key = createPublicKey({ key: spki, format: "der", type: "spki" })
    if (alg === ALGORITHMS.ES256) return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? key : null
    if (alg === ALGORITHMS.RS256) return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : null
    return null
  } catch {
    return null
  }
}

export interface StoredPasskey {
  credentialId: string
  email: string
  publicKey: string
  alg: number
  signCount: number
  name: string
  rpId: string
  createdAt: string
  lastUsedAt: string | null
}

export interface AssertionInput {
  credentialId: string
  clientDataJSON: Buffer
  authenticatorData: Buffer
  signature: Buffer
}

/** One assertion against one stored passkey. The sign count must rise unless both counts are zero (synced passkeys). */
export function verifyAssertion(input: AssertionInput, key: StoredPasskey, challenge: string, rp: RelyingParty): { ok: true; signCount: number } | Refusal {
  const cd = checkClientData(input.clientDataJSON, "webauthn.get", challenge, rp)
  if (!cd.ok) return cd
  const ad = checkAuthData(parseAuthData(input.authenticatorData), rp)
  if (!ad.ok) return ad
  const pub = publicKeyFor(Buffer.from(key.publicKey, "base64url"), key.alg)
  if (!pub) return { ok: false, reason: "stored key unusable" }
  const signed = Buffer.concat([input.authenticatorData, sha256(input.clientDataJSON)])
  let good = false
  try {
    good = verifySignature("sha256", signed, pub, input.signature)
  } catch {
    good = false
  }
  if (!good) return { ok: false, reason: "bad signature" }
  const count = ad.a.signCount
  if ((count !== 0 || key.signCount !== 0) && count <= key.signCount) return { ok: false, reason: "sign count did not rise" }
  return { ok: true, signCount: count }
}

export interface RegistrationInput {
  credentialId: string
  clientDataJSON: Buffer
  authenticatorData: Buffer
  publicKey: Buffer
  alg: number
}

export function verifyRegistration(input: RegistrationInput, challenge: string, rp: RelyingParty): { ok: true; signCount: number } | Refusal {
  const cd = checkClientData(input.clientDataJSON, "webauthn.create", challenge, rp)
  if (!cd.ok) return cd
  const ad = checkAuthData(parseAuthData(input.authenticatorData), rp)
  if (!ad.ok) return ad
  if (!ad.a.credentialId || b64u(ad.a.credentialId) !== input.credentialId) return { ok: false, reason: "credential id does not match" }
  if (!publicKeyFor(input.publicKey, input.alg)) return { ok: false, reason: "unsupported key" }
  return { ok: true, signCount: ad.a.signCount }
}

// ── The ceremony, over a store ──────────────────────────────────────────────────────────────────────────────────────

export interface Challenge {
  id: string
  challenge: string
  purpose: "assert" | "register"
  email: string
  sessionKey: string
  expiresAt: string
}

export interface StepUpRecord {
  id: string
  email: string
  sessionKey: string
  credentialId: string
  createdAt: string
  expiresAt: string
}

/** Where passkeys, challenges and step-ups live: Firestore in production (founder-step-up-server.ts), memory in tests. */
export interface StepUpStore {
  listPasskeys(email: string): Promise<StoredPasskey[]>
  getPasskey(credentialId: string): Promise<StoredPasskey | null>
  addPasskey(p: StoredPasskey): Promise<void>
  /** Sets the count only if it is still `from`, so two assertions racing on one count cannot both pass. */
  recordUse(credentialId: string, from: number, to: number, at: string): Promise<boolean>
  putChallenge(c: Challenge): Promise<void>
  /** Returns the challenge and deletes it in one step: single use. */
  takeChallenge(id: string): Promise<Challenge | null>
  putStepUp(r: StepUpRecord): Promise<void>
  getStepUp(id: string): Promise<StepUpRecord | null>
}

export interface FounderContext {
  email: string
  sessionKey: string
  now: Date
}

export async function beginChallenge(store: StepUpStore, purpose: Challenge["purpose"], ctx: FounderContext): Promise<{ challengeId: string; challenge: string; credentialIds: string[] }> {
  const c: Challenge = {
    id: newSecret(),
    challenge: newSecret(),
    purpose,
    email: ctx.email.toLowerCase(),
    sessionKey: ctx.sessionKey,
    expiresAt: new Date(ctx.now.getTime() + CHALLENGE_TTL_MS).toISOString(),
  }
  await store.putChallenge(c)
  const credentialIds = (await store.listPasskeys(c.email)).map((p) => p.credentialId)
  return { challengeId: c.id, challenge: c.challenge, credentialIds }
}

async function takeOwnChallenge(store: StepUpStore, id: string, purpose: Challenge["purpose"], ctx: FounderContext): Promise<{ ok: true; c: Challenge } | Refusal> {
  const c = await store.takeChallenge(id)
  if (!c) return { ok: false, reason: "challenge unknown or already used" }
  if (c.purpose !== purpose) return { ok: false, reason: "challenge for another purpose" }
  if (c.email !== ctx.email.toLowerCase() || c.sessionKey !== ctx.sessionKey) return { ok: false, reason: "challenge from another session" }
  if (Date.parse(c.expiresAt) <= ctx.now.getTime()) return { ok: false, reason: "challenge expired" }
  return { ok: true, c }
}

/** A verified assertion opens the window: returns the cookie's id, which only the cookie holds. */
export async function finishAssertion(store: StepUpStore, challengeId: string, input: AssertionInput, rp: RelyingParty, ctx: FounderContext): Promise<{ ok: true; token: string; expiresAt: string } | Refusal> {
  const taken = await takeOwnChallenge(store, challengeId, "assert", ctx)
  if (!taken.ok) return taken
  const key = await store.getPasskey(input.credentialId)
  if (!key || key.email !== ctx.email.toLowerCase()) return { ok: false, reason: "passkey not registered to the founder" }
  if (key.rpId !== rp.rpId) return { ok: false, reason: "passkey made for another host" }
  const v = verifyAssertion(input, key, taken.c.challenge, rp)
  if (!v.ok) return v
  if (!(await store.recordUse(key.credentialId, key.signCount, v.signCount, ctx.now.toISOString()))) return { ok: false, reason: "sign count changed meanwhile" }
  const token = newSecret()
  const expiresAt = new Date(ctx.now.getTime() + STEP_UP_WINDOW_MS).toISOString()
  await store.putStepUp({ id: stepUpRecordId(token), email: key.email, sessionKey: ctx.sessionKey, credentialId: key.credentialId, createdAt: ctx.now.toISOString(), expiresAt })
  return { ok: true, token, expiresAt }
}

/**
 * Whether adding a passkey on `rpId` needs a live step-up first. On production, yes once he has a passkey on any host,
 * so a copied session cookie cannot register a "first" passkey on another host serving production and step up there. A
 * preview signs in to the staging project and every push serves a new host, so there only a passkey on this host counts:
 * otherwise his first preview passkey would lock every later preview. `preview` is true only on a Vercel preview.
 */
export function registrationNeedsStepUp(existing: readonly Pick<StoredPasskey, "rpId">[], rpId: string, preview: boolean): boolean {
  return preview ? existing.some((k) => k.rpId === rpId) : existing.length > 0
}

/** A new passkey: the first needs only the founder session; each later one needs a live step-up (`steppedUp`). */
export async function finishRegistration(
  store: StepUpStore,
  challengeId: string,
  input: RegistrationInput & { name: string },
  rp: RelyingParty,
  ctx: FounderContext & { steppedUp: boolean; preview?: boolean },
): Promise<{ ok: true; passkey: StoredPasskey } | Refusal> {
  const taken = await takeOwnChallenge(store, challengeId, "register", ctx)
  if (!taken.ok) return taken
  const existing = await store.listPasskeys(ctx.email.toLowerCase())
  if (registrationNeedsStepUp(existing, rp.rpId, ctx.preview === true) && !ctx.steppedUp) return { ok: false, reason: "a passkey exists: confirm with it first" }
  if (await store.getPasskey(input.credentialId)) return { ok: false, reason: "passkey already registered" }
  const v = verifyRegistration(input, taken.c.challenge, rp)
  if (!v.ok) return v
  const passkey: StoredPasskey = {
    credentialId: input.credentialId,
    email: ctx.email.toLowerCase(),
    publicKey: b64u(input.publicKey),
    alg: input.alg,
    signCount: v.signCount,
    name: input.name.slice(0, 60) || "Passkey",
    rpId: rp.rpId,
    createdAt: ctx.now.toISOString(),
    lastUsedAt: null,
  }
  await store.addPasskey(passkey)
  return { ok: true, passkey }
}

/** Whether this session holds a live step-up: the cookie's id, found, unexpired, the same founder and the same session. */
export async function checkStepUp(store: StepUpStore, token: string | undefined, ctx: FounderContext): Promise<{ ok: true; expiresAt: string } | Refusal> {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false, reason: "no step-up" }
  const r = await store.getStepUp(stepUpRecordId(token))
  if (!r) return { ok: false, reason: "step-up unknown" }
  if (Date.parse(r.expiresAt) <= ctx.now.getTime()) return { ok: false, reason: "step-up expired" }
  if (r.email !== ctx.email.toLowerCase()) return { ok: false, reason: "step-up for another person" }
  if (r.sessionKey !== ctx.sessionKey) return { ok: false, reason: "step-up from another session" }
  return { ok: true, expiresAt: r.expiresAt }
}

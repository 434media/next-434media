/**
 * Offline. The founder step-up (TSK-114, H8; lib/founder-step-up.ts). Keys are generated here, P-256 and RSA, so the
 * real cryptography runs: a valid assertion passes, and each way one can be wrong is refused. The store is in memory.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  ALGORITHMS,
  CHALLENGE_TTL_MS,
  STEP_UP,
  STEP_UP_WINDOW_MS,
  b64u,
  beginChallenge,
  checkStepUp,
  controlsChangeLoosens,
  finishAssertion,
  finishRegistration,
  sessionKey,
  type Challenge,
  type ControlsView,
  type FounderContext,
  type RelyingParty,
  type StepUpRecord,
  type StepUpStore,
  type StoredPasskey,
} from "../founder-step-up"

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest()
const RP: RelyingParty = { origin: "https://admin.example.test", rpId: "admin.example.test" }
const FOUNDER = "founder@example.test"
const T0 = new Date("2026-12-14T18:00:00.000Z")
const SESSION_A = sessionKey(FOUNDER, new Date("2026-12-15T12:00:00.000Z"))!
const SESSION_B = sessionKey(FOUNDER, new Date("2026-12-15T13:00:00.000Z"))!
const ctx = (over: Partial<FounderContext> = {}): FounderContext => ({ email: FOUNDER, sessionKey: SESSION_A, now: T0, ...over })
const later = (ms: number) => new Date(T0.getTime() + ms)

class MemoryStore implements StepUpStore {
  passkeys = new Map<string, StoredPasskey>()
  challenges = new Map<string, Challenge>()
  stepUps = new Map<string, StepUpRecord>()
  async listPasskeys(email: string) {
    return [...this.passkeys.values()].filter((p) => p.email === email.toLowerCase())
  }
  async getPasskey(id: string) {
    return this.passkeys.get(id) ?? null
  }
  async addPasskey(p: StoredPasskey) {
    this.passkeys.set(p.credentialId, { ...p })
  }
  async recordUse(id: string, from: number, to: number, at: string) {
    const p = this.passkeys.get(id)
    if (!p || p.signCount !== from) return false
    this.passkeys.set(id, { ...p, signCount: to, lastUsedAt: at })
    return true
  }
  async putChallenge(c: Challenge) {
    this.challenges.set(c.id, c)
  }
  async takeChallenge(id: string) {
    const c = this.challenges.get(id) ?? null
    this.challenges.delete(id)
    return c
  }
  async putStepUp(r: StepUpRecord) {
    this.stepUps.set(r.id, r)
  }
  async getStepUp(id: string) {
    return this.stepUps.get(id) ?? null
  }
}

/** A software authenticator: what a phone or a Mac does, with a key made in the test. */
class Authenticator {
  readonly id = b64u(randomBytes(32))
  private readonly priv: KeyObject
  readonly spki: Buffer
  count = 0
  constructor(readonly alg: number = ALGORITHMS.ES256) {
    const pair = alg === ALGORITHMS.ES256 ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("rsa", { modulusLength: 2048 })
    this.priv = pair.privateKey
    this.spki = pair.publicKey.export({ type: "spki", format: "der" })
  }
  authData(o: { rpId?: string; flags?: number; count?: number; attested?: boolean } = {}) {
    const head = Buffer.alloc(37)
    sha256(o.rpId ?? RP.rpId).copy(head, 0)
    head[32] = (o.flags ?? 0x05) | (o.attested ? 0x40 : 0)
    head.writeUInt32BE(o.count ?? this.count, 33)
    if (!o.attested) return head
    const id = Buffer.from(this.id, "base64url")
    const len = Buffer.alloc(2)
    len.writeUInt16BE(id.length)
    return Buffer.concat([head, Buffer.alloc(16), len, id, Buffer.from([0xa0])])
  }
  clientData(type: string, challenge: string, origin = RP.origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  }
  register(challenge: string, o: { flags?: number } = {}) {
    return { credentialId: this.id, clientDataJSON: this.clientData("webauthn.create", challenge), authenticatorData: this.authData({ attested: true, flags: o.flags }), publicKey: this.spki, alg: this.alg, name: "Test Mac" }
  }
  assert(challenge: string, o: { type?: string; origin?: string; rpId?: string; flags?: number; count?: number; signer?: Authenticator } = {}) {
    if (o.count === undefined && this.count) this.count++
    const authenticatorData = this.authData({ rpId: o.rpId, flags: o.flags, count: o.count ?? this.count })
    const clientDataJSON = this.clientData(o.type ?? "webauthn.get", challenge, o.origin)
    const signer = o.signer ?? this
    const signature = sign("sha256", Buffer.concat([authenticatorData, sha256(clientDataJSON)]), signer.priv)
    return { credentialId: this.id, clientDataJSON, authenticatorData, signature }
  }
}

async function registered(alg?: number) {
  const store = new MemoryStore()
  const device = new Authenticator(alg)
  const c = await beginChallenge(store, "register", ctx())
  const r = await finishRegistration(store, c.challengeId, device.register(c.challenge), RP, { ...ctx(), steppedUp: false })
  assert.ok(r.ok, r.ok ? "" : r.reason)
  return { store, device }
}

async function assertWith(store: MemoryStore, make: (challenge: string) => ReturnType<Authenticator["assert"]>, c: FounderContext = ctx()) {
  const ch = await beginChallenge(store, "assert", c)
  return finishAssertion(store, ch.challengeId, make(ch.challenge), RP, c)
}

const refused = (r: { ok: boolean; reason?: string }, reason: string) => {
  assert.equal(r.ok, false, `expected refusal: ${reason}`)
  assert.equal(r.reason, reason)
}

// ── Passes ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test("a valid ES256 assertion opens a ten-minute step-up bound to this session", async () => {
  const { store, device } = await registered()
  const r = await assertWith(store, (ch) => device.assert(ch))
  assert.ok(r.ok)
  assert.equal(r.expiresAt, later(STEP_UP_WINDOW_MS).toISOString())
  assert.equal(store.stepUps.size, 1)
  assert.ok(![...store.stepUps.keys()].includes(r.token), "the store holds a hash of the cookie's id, never the id")
  assert.deepEqual(await checkStepUp(store, r.token, ctx({ now: later(STEP_UP_WINDOW_MS - 1000) })), { ok: true, expiresAt: r.expiresAt })
})

test("a valid RS256 assertion passes too", async () => {
  const { store, device } = await registered(ALGORITHMS.RS256)
  assert.ok((await assertWith(store, (ch) => device.assert(ch))).ok)
})

test("a rising sign count passes and is stored; two zero counts (synced passkeys) pass", async () => {
  const { store, device } = await registered()
  assert.ok((await assertWith(store, (ch) => device.assert(ch, { count: 0 }))).ok)
  assert.ok((await assertWith(store, (ch) => device.assert(ch, { count: 3 }))).ok)
  assert.equal(store.passkeys.get(device.id)!.signCount, 3)
})

// ── Refused: the assertion ──────────────────────────────────────────────────────────────────────────────────────────

test("refused: a wrong origin, rpId, type or challenge", async () => {
  const { store, device } = await registered()
  refused(await assertWith(store, (ch) => device.assert(ch, { origin: "https://evil.example.test" })), "wrong origin")
  refused(await assertWith(store, (ch) => device.assert(ch, { rpId: "preview.example.test" })), "wrong rpId")
  refused(await assertWith(store, (ch) => device.assert(ch, { type: "webauthn.create" })), "wrong ceremony type")
  refused(await assertWith(store, () => device.assert(b64u(randomBytes(32)))), "wrong challenge")
})

test("refused: no user verification, or no user presence", async () => {
  const { store, device } = await registered()
  refused(await assertWith(store, (ch) => device.assert(ch, { flags: 0x01 })), "user not verified")
  refused(await assertWith(store, (ch) => device.assert(ch, { flags: 0x04 })), "user not present")
})

test("refused: a signature by another key", async () => {
  const { store, device } = await registered()
  refused(await assertWith(store, (ch) => device.assert(ch, { signer: new Authenticator() })), "bad signature")
})

test("refused: a sign count that does not rise", async () => {
  const { store, device } = await registered()
  assert.ok((await assertWith(store, (ch) => device.assert(ch, { count: 5 }))).ok)
  refused(await assertWith(store, (ch) => device.assert(ch, { count: 5 })), "sign count did not rise")
  refused(await assertWith(store, (ch) => device.assert(ch, { count: 4 })), "sign count did not rise")
  refused(await assertWith(store, (ch) => device.assert(ch, { count: 0 })), "sign count did not rise")
})

test("refused: an expired challenge, a reused one, and one from another session", async () => {
  const { store, device } = await registered()
  const ch = await beginChallenge(store, "assert", ctx())
  refused(await finishAssertion(store, ch.challengeId, device.assert(ch.challenge), RP, ctx({ now: later(CHALLENGE_TTL_MS) })), "challenge expired")
  refused(await finishAssertion(store, ch.challengeId, device.assert(ch.challenge), RP, ctx()), "challenge unknown or already used")
  const other = await beginChallenge(store, "assert", ctx({ sessionKey: SESSION_B }))
  refused(await finishAssertion(store, other.challengeId, device.assert(other.challenge), RP, ctx()), "challenge from another session")
  const reg = await beginChallenge(store, "register", ctx())
  refused(await finishAssertion(store, reg.challengeId, device.assert(reg.challenge), RP, ctx()), "challenge for another purpose")
})

test("refused: a passkey made for another host, or registered to someone else", async () => {
  const { store, device } = await registered()
  const elsewhere: RelyingParty = { origin: "https://preview.example.test", rpId: "preview.example.test" }
  const ch = await beginChallenge(store, "assert", ctx())
  refused(await finishAssertion(store, ch.challengeId, device.assert(ch.challenge, { origin: elsewhere.origin, rpId: elsewhere.rpId }), elsewhere, ctx()), "passkey made for another host")
  const stranger = new Authenticator()
  refused(await assertWith(store, (c) => stranger.assert(c)), "passkey not registered to the founder")
})

// ── Refused: the cookie ─────────────────────────────────────────────────────────────────────────────────────────────

test("refused: a missing, forged or expired cookie, or one from another session", async () => {
  const { store, device } = await registered()
  const r = await assertWith(store, (ch) => device.assert(ch))
  assert.ok(r.ok)
  refused(await checkStepUp(store, undefined, ctx()), "no step-up")
  refused(await checkStepUp(store, "not-a-token", ctx()), "no step-up")
  refused(await checkStepUp(store, b64u(randomBytes(32)), ctx()), "step-up unknown")
  refused(await checkStepUp(store, r.token, ctx({ now: later(STEP_UP_WINDOW_MS) })), "step-up expired")
  refused(await checkStepUp(store, r.token, ctx({ sessionKey: SESSION_B })), "step-up from another session")
  refused(await checkStepUp(store, r.token, ctx({ email: "someone@example.test" })), "step-up for another person")
})

test("a session key needs the signed expiry: a session without one cannot step up", () => {
  assert.equal(sessionKey(FOUNDER, null), null)
  assert.notEqual(SESSION_A, SESSION_B, "each sign-in binds its own step-ups")
  assert.equal(sessionKey(" Founder@Example.TEST ", new Date("2026-12-15T12:00:00.000Z")), SESSION_A)
})

// ── Registration ────────────────────────────────────────────────────────────────────────────────────────────────────

test("registration: the first passkey needs only the session; a later one needs a live step-up", async () => {
  const { store } = await registered()
  const second = new Authenticator()
  const c1 = await beginChallenge(store, "register", ctx())
  refused(await finishRegistration(store, c1.challengeId, second.register(c1.challenge), RP, { ...ctx(), steppedUp: false }), "a passkey exists: confirm with it first")
  const c2 = await beginChallenge(store, "register", ctx())
  assert.ok((await finishRegistration(store, c2.challengeId, second.register(c2.challenge), RP, { ...ctx(), steppedUp: true })).ok)
  assert.equal((await store.listPasskeys(FOUNDER)).length, 2)
})

test("registration: a passkey on any host blocks a first passkey on another host (a copied cookie cannot start over)", async () => {
  const { store } = await registered()
  const elsewhere: RelyingParty = { origin: "https://other-alias.example.test", rpId: "other-alias.example.test" }
  const device = new Authenticator()
  const c = await beginChallenge(store, "register", ctx())
  const input = { ...device.register(c.challenge), clientDataJSON: device.clientData("webauthn.create", c.challenge, elsewhere.origin), authenticatorData: device.authData({ rpId: elsewhere.rpId, attested: true }) }
  refused(await finishRegistration(store, c.challengeId, input, elsewhere, { ...ctx(), steppedUp: false }), "a passkey exists: confirm with it first")
})

test("registration is refused without user verification, with a mismatched credential id, or a key that does not match its algorithm", async () => {
  const store = new MemoryStore()
  const device = new Authenticator()
  const c1 = await beginChallenge(store, "register", ctx())
  refused(await finishRegistration(store, c1.challengeId, device.register(c1.challenge, { flags: 0x01 }), RP, { ...ctx(), steppedUp: false }), "user not verified")
  const c2 = await beginChallenge(store, "register", ctx())
  refused(await finishRegistration(store, c2.challengeId, { ...device.register(c2.challenge), credentialId: b64u(randomBytes(32)) }, RP, { ...ctx(), steppedUp: false }), "credential id does not match")
  // A key that does not match its algorithm: a P-384 key, or an RSA key, declared as ES256 (P-256 only).
  const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ type: "spki", format: "der" })
  const c3 = await beginChallenge(store, "register", ctx())
  refused(await finishRegistration(store, c3.challengeId, { ...device.register(c3.challenge), publicKey: p384, alg: ALGORITHMS.ES256 }, RP, { ...ctx(), steppedUp: false }), "unsupported key")
  const rsa = new Authenticator(ALGORITHMS.RS256)
  const c4 = await beginChallenge(store, "register", ctx())
  refused(await finishRegistration(store, c4.challengeId, { ...device.register(c4.challenge), publicKey: rsa.spki, alg: ALGORITHMS.ES256 }, RP, { ...ctx(), steppedUp: false }), "unsupported key")
  assert.equal(store.passkeys.size, 0)
})

// ── What needs it ───────────────────────────────────────────────────────────────────────────────────────────────────

const OFF: ControlsView = { intakeMode: "off", poliMode: "off", scoutMode: "off", intakeSends: false, ask: false }
const ON: ControlsView = { intakeMode: "draft", poliMode: "proof", scoutMode: "proof", intakeSends: true, ask: true }

test("tightening passes without a step-up: a mode down, sends off, Ask off, or the same value again", () => {
  for (const change of [{ intakeMode: "off" as const }, { poliMode: "off" as const }, { intakeSends: false }, { ask: false }, { intakeMode: "proof" as const }])
    assert.equal(controlsChangeLoosens(ON, change), false, JSON.stringify(change))
  assert.equal(controlsChangeLoosens(ON, { intakeMode: "draft", intakeSends: true, ask: true }), false, "the same value is not a change")
  for (const change of [{ intakeMode: "off" as const }, { intakeSends: false }, { ask: false }]) assert.equal(controlsChangeLoosens(null, change), false)
})

test("loosening needs a step-up: resume, a mode up, sends on, Ask on; and any loosening when the switch cannot be read", () => {
  for (const change of [{ resume: true }, { intakeMode: "proof" as const }, { scoutMode: "proof" as const }, { intakeSends: true }, { ask: true }])
    assert.equal(controlsChangeLoosens(OFF, change), true, JSON.stringify(change))
  assert.equal(controlsChangeLoosens({ ...ON, intakeMode: "proof" }, { intakeMode: "draft" }), true)
  assert.equal(controlsChangeLoosens(null, { poliMode: "proof" }), true)
  assert.equal(controlsChangeLoosens(null, { ask: true }), true)
})

test("STEP_UP holds every action, and sends sit on one line of their own (Q2: taking them out is a one-line change)", () => {
  assert.deepEqual([...STEP_UP].sort(), ["agents-loosen", "exam-spend", "quickbooks-connect", "send", "skill-pin"])
  const src = readFileSync(join(__dirname, "..", "founder-step-up.ts"), "utf8")
  const lines = src.split("\n").filter((l) => /^\s*"send",/.test(l))
  assert.equal(lines.length, 1)
  assert.doesNotMatch(lines[0], /"(agents-loosen|skill-pin|exam-spend|quickbooks-connect)"/)
})

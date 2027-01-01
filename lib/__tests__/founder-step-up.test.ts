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
  ifFounder,
  registrationNeedsStepUp,
  sessionKey,
  teamEditNeedsStepUp,
  type Challenge,
  type ControlsView,
  type FounderContext,
  type RelyingParty,
  type StepUpRecord,
  type StepUpStore,
  type StoredPasskey,
} from "../founder-step-up"
import { NOT_KEPT, STEP_UP_EVENT, passkeyError, withStepUp } from "../../components/admin/agents/step-up"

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

test("a window opened by Touch ID holds for every check in the same session until it runs out (the #422 preview test)", async () => {
  // On 2026-12-15 the window opened at 20:27:44 and was honoured at 20:28:13; the request at 20:31:17 arrived with no
  // window id at all ("no step-up"). The server side holds at each of those offsets; what failed was the browser.
  const { store, device } = await registered()
  const r = await assertWith(store, (ch) => device.assert(ch))
  assert.ok(r.ok)
  for (const s of [1, 29, 88, 213, 599]) assert.ok((await checkStepUp(store, r.token, ctx({ now: later(s * 1000) }))).ok, `holds at ${s}s`)
  refused(await checkStepUp(store, undefined, ctx({ now: later(213_000) })), "no step-up")
  refused(await checkStepUp(store, r.token, ctx({ now: later(STEP_UP_WINDOW_MS) })), "step-up expired")
  const route = readFileSync(join(__dirname, "..", "..", "app", "api", "admin", "agent", "step-up", "route.ts"), "utf8")
  assert.match(route, /\{ active: false, reason: live\.reason \}/, "the Touch ID state says why a window is not open")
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

test("registration on a preview: only a passkey on the same host counts, since every push serves a new host", async () => {
  const { store } = await registered()
  const nextPush: RelyingParty = { origin: "https://next-push.example.test", rpId: "next-push.example.test" }
  const device = new Authenticator()
  const c = await beginChallenge(store, "register", ctx())
  const input = { ...device.register(c.challenge), clientDataJSON: device.clientData("webauthn.create", c.challenge, nextPush.origin), authenticatorData: device.authData({ rpId: nextPush.rpId, attested: true }) }
  assert.ok((await finishRegistration(store, c.challengeId, input, nextPush, { ...ctx(), steppedUp: false, preview: true })).ok)
  // A second passkey on that same preview host still needs a live step-up.
  const again = new Authenticator()
  const c2 = await beginChallenge(store, "register", ctx())
  const input2 = { ...again.register(c2.challenge), clientDataJSON: again.clientData("webauthn.create", c2.challenge, nextPush.origin), authenticatorData: again.authData({ rpId: nextPush.rpId, attested: true }) }
  refused(await finishRegistration(store, c2.challengeId, input2, nextPush, { ...ctx(), steppedUp: false, preview: true }), "a passkey exists: confirm with it first")
  // Production counts every host; a preview only its own.
  const keys = [{ rpId: "admin.example.test" }]
  assert.equal(registrationNeedsStepUp(keys, "other.example.test", false), true)
  assert.equal(registrationNeedsStepUp(keys, "other.example.test", true), false)
  assert.equal(registrationNeedsStepUp(keys, "admin.example.test", true), true)
  assert.equal(registrationNeedsStepUp([], "admin.example.test", false), false)
  const route = readFileSync(join(__dirname, "..", "..", "app", "api", "admin", "agent", "step-up", "route.ts"), "utf8")
  assert.match(route, /const preview = process\.env\.VERCEL_ENV === "preview"/, "only an explicit Vercel preview relaxes it")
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
  assert.deepEqual([...STEP_UP].sort(), ["agents-loosen", "contacts-delete", "exam-spend", "publish", "quickbooks-connect", "send", "skill-pin", "team-access"])
  const src = readFileSync(join(__dirname, "..", "founder-step-up.ts"), "utf8")
  const lines = src.split("\n").filter((l) => /^\s*"send",/.test(l))
  assert.equal(lines.length, 1)
  assert.doesNotMatch(lines[0], /"(agents-loosen|skill-pin|exam-spend|quickbooks-connect|team-access|publish|contacts-delete)"/)
})

test("ifFounder: the founder confirms, his unverified address and no session are refused, and everyone else passes", () => {
  const session = (email: string, emailVerified: boolean | undefined = true) => ({ email, name: "x", emailVerified })
  const founders = [FOUNDER, "second@example.test"]
  for (const email of [FOUNDER, "Founder@Example.Test", "second@example.test"]) assert.deepEqual(ifFounder(session(email), founders), { kind: "step-up" }, email)
  for (const verified of [false, undefined]) {
    const r = ifFounder({ ...session(FOUNDER), emailVerified: verified }, founders)
    assert.equal(r.kind === "refuse" && r.why, "unverified", "never taken for someone else")
    assert.equal(r.kind === "refuse" && r.status, 403)
  }
  const none = ifFounder(null, founders)
  assert.equal(none.kind === "refuse" && none.status, 401)
  // Someone else, verified or not: whether their address is verified is not this gate's business.
  for (const verified of [true, false, undefined]) assert.deepEqual(ifFounder({ ...session("editor@example.test"), emailVerified: verified }, founders), { kind: "pass", why: "someone_else" })
  for (const email of [FOUNDER, "editor@example.test"]) assert.deepEqual(ifFounder(session(email), []), { kind: "pass", why: "not_configured" })
})

test("teamEditNeedsStepUp: a role, an address or a reactivation; never a sign out everywhere, a deactivation or a profile edit", () => {
  for (const edit of [{ role: "crm_only" }, { email: "x" }, { isActive: true }, { isActive: null }, { isActive: "false" }, { role: "intern", isActive: false }, { signOutEverywhere: "true", role: "intern" }])
    assert.equal(teamEditNeedsStepUp(edit), true, JSON.stringify(edit))
  for (const edit of [{}, { isActive: false }, { signOutEverywhere: true }, { signOutEverywhere: true, role: "crm_super_admin" }, { signOutEverywhere: false }])
    assert.equal(teamEditNeedsStepUp(edit), false, JSON.stringify(edit))
})

// ── The browser half (components/admin/agents/step-up.ts), with the browser's globals stood in for ──────────────────

function fakeBrowser(o: { get?: () => Promise<unknown> } = {}) {
  const steps: string[] = []
  const announced: string[] = []
  const win = Object.assign(new EventTarget(), { PublicKeyCredential: function PublicKeyCredential() {} })
  win.addEventListener(STEP_UP_EVENT, () => announced.push(STEP_UP_EVENT))
  const buf = (n: number) => new Uint8Array(n).buffer
  const cred = { rawId: buf(32), response: { clientDataJSON: buf(10), authenticatorData: buf(37), signature: buf(64) } }
  const g = globalThis as Record<string, unknown>
  const saved = { window: g.window, fetch: g.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") }
  g.window = win
  Object.defineProperty(globalThis, "navigator", { value: { credentials: { get: o.get ?? (async () => cred) } }, configurable: true, writable: true })
  g.fetch = async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { step?: string }
    steps.push(String(body.step))
    if (body.step === "begin") return Response.json({ challengeId: "c".repeat(43), challenge: b64u(randomBytes(32)), rpId: RP.rpId, credentialIds: [b64u(randomBytes(16))] })
    return Response.json({ ok: true })
  }
  const restore = () => {
    g.window = saved.window
    g.fetch = saved.fetch
    if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator)
    else delete g.navigator
  }
  return { steps, announced, restore }
}
const needed = () => Response.json({ error: "Confirm with Touch ID first", stepUp: "required" }, { status: 403 })
const answers = (...rs: (() => Response)[]) => {
  let i = 0
  return async () => rs[Math.min(i++, rs.length - 1)]()
}

test("withStepUp: asks once, announces the window to the Touch ID row, and retries", async () => {
  const b = fakeBrowser()
  try {
    const res = await withStepUp(answers(needed, () => Response.json({ ok: true })))
    assert.equal(res.status, 200)
    assert.deepEqual(b.steps, ["begin", "assert"])
    assert.deepEqual(b.announced, [STEP_UP_EVENT])
    const plain = fakeBrowser()
    try {
      assert.equal((await withStepUp(answers(() => Response.json({ error: "Forbidden" }, { status: 403 })))).status, 403)
      assert.deepEqual(plain.steps, [], "a 403 that does not ask for Touch ID is returned as it is")
    } finally {
      plain.restore()
    }
  } finally {
    b.restore()
  }
})

test("withStepUp: for anyone the server does not ask, the request goes out once and its own answer comes back, unread", async () => {
  const b = fakeBrowser()
  try {
    for (const own of [
      Response.json({ success: true }),
      Response.json({ error: "Forbidden: your role cannot send" }, { status: 403 }),
      new Response("<h1>Forbidden</h1>", { status: 403 }),
      Response.json({ code: "opted_out", canOverride: true }, { status: 409 }),
      Response.json({ error: "Publisher disabled" }, { status: 423 }),
      Response.json({ error: "Failed" }, { status: 500 }),
    ]) {
      let sent = 0
      const res = await withStepUp(async () => (sent++, own))
      assert.equal(res, own, `${own.status}: the same answer, not a copy`)
      assert.equal(res.bodyUsed, false, "the page can still read it")
      assert.equal(sent, 1, `${own.status}: sent once`)
    }
    assert.deepEqual(b.steps, [], "Touch ID is never asked for")
  } finally {
    b.restore()
  }
})

test("every page that calls a route asking the founder does it through withStepUp", () => {
  const root = join(__dirname, "..", "..")
  for (const [file, calls] of Object.entries({
    // Add, role, active, delete. Signing out everywhere and the profile edit are plain: the server never asks for them.
    "components/crm/settings/TeamMembersTab.tsx": [/withStepUp\(\(\) => fetch\((?:"\/api\/admin\/team-members"|`\/api\/admin\/team-members\?id=)/g, 4],
    "hooks/useLeadHandlers.ts": [/withStepUp\(\(\) => fetch\(`\/api\/admin\/leads\/\$\{id\}\/(?:send-outreach|sequence)`/g, 2],
    "components/admin/people/InboxReplyModal.tsx": [/withStepUp\(\(\) => fetch\(`\/api\/admin\/contact-forms\/[^`]+\/reply`/g, 1],
    "components/admin/brands/BrandShares.tsx": [/withStepUp\(\(\) => fetch\(`\/api\/admin\/brands\/[^`]+\/shares`, \{ method: "POST"/g, 1],
    "components/crm/RowApprovalDrawer.tsx": [/withStepUp\(\(\) => fetch\(`\/api\/admin\/content\/rows\/[^`]+`, \{ method,/g, 1],
    "components/crm/ContentDetailDrawer.tsx": [/withStepUp\(\(\)=>fetch\(endpoint,\{method:"POST"/g, 1],
  } satisfies Record<string, [RegExp, number]>))
    assert.equal(readFileSync(join(root, file), "utf8").match(calls[0])?.length, calls[1], file)
})

test("withStepUp: Touch ID accepted but the retry still unconfirmed says so, instead of asking again", async () => {
  const b = fakeBrowser()
  try {
    const res = await withStepUp(answers(needed, needed))
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { error: NOT_KEPT })
    assert.deepEqual(b.steps, ["begin", "assert"], "one Touch ID, not a loop")
  } finally {
    b.restore()
  }
})

test("withStepUp: a Touch ID the browser does not finish stops before the verify step and gives the browser's reason (20:31)", async () => {
  const b = fakeBrowser({ get: async () => { throw new DOMException("The document is not focused.", "NotAllowedError") } })
  try {
    const res = await withStepUp(answers(needed))
    assert.equal(res.status, 403)
    const { error } = (await res.json()) as { error: string }
    assert.equal(error, "Touch ID did not finish (The document is not focused). Click Confirm now in the Touch ID row on the Agents page, then try again.")
    assert.deepEqual(b.steps, ["begin"], "no verify request, as the preview logs showed")
    assert.deepEqual(b.announced, [])
  } finally {
    b.restore()
  }
})

test("passkeyError names the browser's reason for each kind of failure", () => {
  assert.equal(passkeyError(new DOMException("", "AbortError")), "Touch ID did not finish (AbortError). Click Confirm now in the Touch ID row on the Agents page, then try again.")
  assert.equal(passkeyError(new DOMException("The authenticator was previously registered.", "InvalidStateError")), "This device already has a passkey for this page (The authenticator was previously registered).")
  assert.equal(passkeyError(new TypeError("PublicKeyCredential is not a constructor")), "This browser could not use a passkey here (PublicKeyCredential is not a constructor). Try Chrome or Safari.")
  assert.equal(passkeyError("odd"), "This browser could not use a passkey here. Try Chrome or Safari.")
})

test("the Touch ID row names a passkey in the page (no window.prompt) and refreshes on any confirmation", () => {
  const src = readFileSync(join(__dirname, "..", "..", "components", "admin", "agents", "StepUpBar.tsx"), "utf8")
  assert.doesNotMatch(src, /\bprompt\s*\(/, "window.prompt throws in Electron and some embedded browsers")
  assert.match(src, /aria-label="Name this passkey"/)
  assert.match(src, /addEventListener\(STEP_UP_EVENT/)
})

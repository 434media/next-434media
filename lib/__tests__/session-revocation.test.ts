/**
 * Offline. "Sign out everywhere" (security log ADM-3): a super admin stamps `sessions_valid_after` on a person's roster
 * record, and getSession refuses any cookie signed in at or before it, on its roster re-check (lib/session-roster.ts).
 * The person stays on the roster and a fresh sign-in works. Invented addresses on the reserved .test domain.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { applyRosterDecision, sessionsValidAfterOf, signedInAt } from "../session-roster"
import { decideRosterSignIn } from "../auth"
import { SESSION_LIFETIME_MS, sessionLifetime } from "../session-cookie"
import type { User } from "../session-cookie"

const USER: User = { email: "staffer@workspace.test", name: "Staffer", role: "crm_only" }
const CUTOFF = Date.parse("2026-12-08T15:00:00.000Z")

test("a session signed in before the cut-off is refused; one signed in after it is admitted", () => {
  const decision = { authorized: true as const, role: "crm_only" as const, sessionsValidAfter: CUTOFF }
  assert.equal(applyRosterDecision(USER, decision, CUTOFF - 1), null)
  assert.equal(applyRosterDecision(USER, decision, CUTOFF), null)
  assert.deepEqual(applyRosterDecision(USER, decision, CUTOFF + 1), USER)
})

test("once a cut-off exists, a session whose sign-in time is unknown is refused", () => {
  assert.equal(applyRosterDecision(USER, { authorized: true, role: "crm_only", sessionsValidAfter: CUTOFF }, null), null)
})

test("no cut-off: sessions are admitted exactly as before", () => {
  assert.deepEqual(applyRosterDecision(USER, { authorized: true, role: "intern" }, null), { ...USER, role: "intern" })
  assert.deepEqual(applyRosterDecision(USER, { authorized: true, role: "intern" }, 0), { ...USER, role: "intern" })
})

test("sign-in time is the signed expiry minus the lifetime, for a sign-in and for a re-issue that keeps the expiry", () => {
  const signIn = new Date("2026-12-08T10:00:00.000Z")
  const issued = sessionLifetime(null, signIn)
  assert.equal(signedInAt(new Date(issued.expiresAt)), signIn.getTime())
  // A profile edit two hours later re-issues with the original expiry, so the sign-in time does not move.
  const reissued = sessionLifetime(new Date(issued.expiresAt), new Date(signIn.getTime() + 2 * 3600_000))
  assert.equal(signedInAt(new Date(reissued.expiresAt)), signIn.getTime())
  assert.equal(signedInAt(null), null)
  assert.equal(SESSION_LIFETIME_MS, 24 * 60 * 60 * 1000)
})

test("sessions_valid_after reads an ISO string or a Firestore Timestamp; anything else is no cut-off", () => {
  assert.equal(sessionsValidAfterOf("2026-12-08T15:00:00.000Z"), CUTOFF)
  assert.equal(sessionsValidAfterOf({ toMillis: () => CUTOFF }), CUTOFF)
  for (const v of [undefined, null, "", "not a date", 12, {}]) assert.equal(sessionsValidAfterOf(v), undefined, String(v))
})

test("the roster decision carries the cut-off, and leaves the decision unchanged without one", () => {
  assert.deepEqual(decideRosterSignIn([{ isActive: true, role: "crm_only", name: "S" }]), {
    authorized: true, role: "crm_only", name: "S",
  })
  assert.deepEqual(
    decideRosterSignIn([{ isActive: true, role: "crm_only", name: "S", sessions_valid_after: "2026-12-08T15:00:00.000Z" }]),
    { authorized: true, role: "crm_only", name: "S", sessionsValidAfter: CUTOFF },
  )
  // A deactivation still wins over everything.
  assert.deepEqual(
    decideRosterSignIn([{ isActive: false, role: "crm_only", sessions_valid_after: "2026-12-08T15:00:00.000Z" }]),
    { authorized: false, reason: "deactivated" },
  )
})

test("getSession applies the cut-off on its roster re-check, owners included", () => {
  const auth = readFileSync(join(__dirname, "..", "auth.ts"), "utf8")
  assert.match(auth, /applyRosterDecision\(parsed\.user, decision, signedInAt\(parsed\.expiresAt\)\)/)
  assert.match(auth, /createRosterChecker\(sessionRosterDecision\)/)
})

test("sign out everywhere is a super-admin action on the team member", () => {
  const route = readFileSync(join(__dirname, "..", "..", "app", "api", "admin", "team-members", "route.ts"), "utf8")
  const patch = route.slice(route.indexOf("export async function PATCH"))
  assert.match(patch.split("\n").slice(0, 4).join("\n"), /requireSuperAdmin\(\)/)
  assert.match(patch, /signOutEverywhere === true[\s\S]*sessions_valid_after: at/)
})

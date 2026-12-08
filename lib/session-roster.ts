import { SESSION_LIFETIME_MS } from "./session-cookie"
import type { AdminRole, User } from "./session-cookie"

/**
 * Per-request roster re-check for admin sessions (security sweep 2026-10-29).
 *
 * The session cookie is signed at sign-in and carries the role for 24 hours. Until this check, deactivating someone in
 * admin settings, removing their roster record or lowering their role changed nothing until that cookie expired: the
 * role was frozen in it. getSession now asks the roster again, at most once a minute per address per server instance,
 * and applies the answer to the cookie's identity:
 *  - no longer admitted (deactivated, removed, duplicate records, invalid role): no session;
 *  - admitted: the session carries the roster's CURRENT role, not the one it was signed with.
 *
 * The decision is the same one sign-in makes (authorizeAdminSignIn), so owners (ADMIN_OWNER_EMAILS) always pass.
 *
 * A failed lookup fails closed, as sign-in does, with one allowance so a brief Firestore blip does not sign everyone out:
 * a decision read successfully within the last five minutes is reused. Past that, everyone but the owners is refused.
 */

export type RosterDecision =
  | { authorized: true; role: AdminRole; name?: string; sessionsValidAfter?: number }
  | { authorized: false; reason: string }

/** How long a roster answer is reused before asking again. */
export const ROSTER_RECHECK_MS = 60 * 1000
/** How long a successful answer may stand in for a failed lookup. */
export const ROSTER_STALE_GRACE_MS = 5 * 60 * 1000

/**
 * When a session was signed in, from its signed expiry (security log ADM-3). A sign-in gets SESSION_LIFETIME_MS and a
 * re-issue keeps the original expiry (sessionLifetime), so expiry minus the lifetime is the original sign-in time for
 * every cookie this code issues, old cookies included, without a new field in the cookie. Null when there is no expiry.
 */
export function signedInAt(expiresAt: Date | null, lifetimeMs: number = SESSION_LIFETIME_MS): number | null {
  if (!expiresAt || Number.isNaN(expiresAt.getTime())) return null
  return expiresAt.getTime() - lifetimeMs
}

/**
 * The session a cookie's user becomes under a roster decision. Pure.
 *
 * "Sign out everywhere" (security log ADM-3) stamps `sessions_valid_after` on the person's roster record; a cookie
 * signed in at or before that moment is refused, while the person stays on the roster and can sign in again. A cookie
 * whose sign-in time cannot be told is refused once a cut-off exists.
 */
export function applyRosterDecision(user: User, decision: RosterDecision, signedIn: number | null = null): User | null {
  if (!decision.authorized) return null
  const cutoff = decision.sessionsValidAfter
  if (typeof cutoff === "number" && (signedIn === null || signedIn <= cutoff)) return null
  return { ...user, role: decision.role }
}

/**
 * `sessions_valid_after` from a roster record as epoch milliseconds: an ISO string (what the admin writes) or a
 * Firestore Timestamp. Anything else, or nothing, is no cut-off.
 */
export function sessionsValidAfterOf(value: unknown): number | undefined {
  if (typeof value === "string") {
    const t = Date.parse(value)
    return Number.isNaN(t) ? undefined : t
  }
  if (value && typeof (value as { toMillis?: unknown }).toMillis === "function") {
    const t = (value as { toMillis: () => number }).toMillis()
    return Number.isFinite(t) ? t : undefined
  }
  return undefined
}

type CacheEntry = { at: number; decision: RosterDecision }

/**
 * A small TTL cache around a roster lookup. `lookup` is the sign-in decision; a result whose reason is `lookup_failed`
 * is treated as "no answer", never cached, and replaced by a recent good answer when there is one.
 */
export function createRosterChecker(
  lookup: (email: string) => Promise<RosterDecision>,
  opts: { now?: () => number; ttlMs?: number; graceMs?: number } = {},
) {
  const now = opts.now ?? Date.now
  const ttl = opts.ttlMs ?? ROSTER_RECHECK_MS
  const grace = opts.graceMs ?? ROSTER_STALE_GRACE_MS
  const cache = new Map<string, CacheEntry>()

  async function decide(email: string): Promise<RosterDecision> {
    const key = email.trim().toLowerCase()
    const hit = cache.get(key)
    const t = now()
    if (hit && t - hit.at < ttl) return hit.decision

    const fresh = await lookup(key)
    if (!fresh.authorized && fresh.reason === "lookup_failed") {
      if (hit && t - hit.at < grace) return hit.decision
      cache.delete(key)
      return fresh
    }
    cache.set(key, { at: t, decision: fresh })
    // Keep the map bounded over a long-lived instance; the roster is small, so this rarely evicts.
    if (cache.size > 500) cache.delete(cache.keys().next().value as string)
    return fresh
  }

  /** Drop one address's cached answer, so a change made on this instance applies on its next request. */
  function forget(email: string) {
    cache.delete(email.trim().toLowerCase())
  }

  return { decide, forget, clear: () => cache.clear() }
}

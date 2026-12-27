import { cookies, headers } from 'next/headers'
import { crossSiteRefused } from './fetch-metadata'
import { ADMIN_ROLES, SESSION_COOKIE, parseSessionCookieWithExpiry, sessionLifetime, signPayload } from './session-cookie'
import type { AdminRole, AuthProvider, User } from './session-cookie'
import { applyRosterDecision, createRosterChecker, sessionsValidAfterOf, signedInAt } from './session-roster'
import type { RosterDecision } from './session-roster'
import { ownerEmailsVariable } from './preview-auth'

export type { AdminRole, AuthProvider, User } from './session-cookie'
export { parseSessionCookie } from './session-cookie'

/**
 * The owners: super admins named in server-only configuration, `ADMIN_OWNER_EMAILS` (comma-separated), set in the
 * Vercel project. An owner is a super admin on every check, even with no roster record and while Firestore is
 * unreachable, so the people who run the admin can always reach its settings. Everyone else's role comes from the
 * roster (`crm_team_members`).
 *
 * No access check in this repository names an address: owners, and the owners-only Facebook recovery in the publisher
 * (app/api/admin/crm/content-posts/[id]/owned-meta), read this setting. Unset, it names no owner, every role comes from
 * the roster, and that recovery is open to no one.
 *
 * On a Vercel preview the owners come from `STAGING_ADMIN_OWNER_EMAILS` instead (Preview only): staging test accounts,
 * never production's owners (lib/preview-auth.ts).
 */

export function ownerEmails(env: Record<string, string | undefined> = process.env): string[] {
  // On a Vercel preview the owners are the staging test accounts (STAGING_ADMIN_OWNER_EMAILS), never production's
  // owners; everywhere else ADMIN_OWNER_EMAILS, exactly as before (lib/preview-auth.ts).
  return (env[ownerEmailsVariable(env)] ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
}

export function isOwnerEmail(email?: string | null, env: Record<string, string | undefined> = process.env): boolean {
  if (!email) return false
  return ownerEmails(env).includes(email.toLowerCase())
}


// Define which admin sections each role can access.
//
// `intern` is a broad-read / narrow-act role (cohort interns): it can VIEW the
// dashboard, CRM, and analytics (read-only — mutating analytics actions like
// goals/annotations are gated at the route level), but is excluded from publish
// and marketing-ops surfaces (blog, email lists, events, feed form). Page-level
// surfaces gated by <AdminRoleGuard> (leads, content, the cohort board, SOPs)
// grant `intern` separately on each page.
export const ADMIN_SECTIONS = {
  dashboard: { path: '/admin', roles: ['full_admin', 'crm_only', 'intern'] },
  analytics: { path: '/admin/analytics', roles: ['full_admin', 'intern'] },
  analyticsInstagram: { path: '/admin/analytics-instagram', roles: ['full_admin', 'intern'] },
  analyticsWeb: { path: '/admin/analytics-web', roles: ['full_admin', 'intern'] },
  blog: { path: '/admin/blog', roles: ['full_admin'] },
  crm: { path: '/admin/opportunities', roles: ['full_admin', 'crm_only', 'intern'] },
  emailLists: { path: '/admin/email-lists', roles: ['full_admin'] },
  events: { path: '/admin/events', roles: ['full_admin'] },
  feedForm: { path: '/admin/feed-form', roles: ['full_admin'] },
} as const

export type AdminSection = keyof typeof ADMIN_SECTIONS

/**
 * Check if a user has access to a specific admin section
 */
/** The roles a session holds: a super admin holds every section role, as the sidebar grants (AdminSidebar grantedRoles). */
function heldRoles(user: User): AdminRole[] {
  const role = user.role || 'crm_only'
  return role === 'crm_super_admin' ? ['crm_super_admin', 'full_admin', 'crm_only', 'intern'] : [role]
}

export function canAccessSection(user: User | null, section: AdminSection): boolean {
  if (!user) return false
  const held = heldRoles(user)
  return (ADMIN_SECTIONS[section].roles as readonly AdminRole[]).some((r) => held.includes(r))
}

/**
 * Check if a user can access a path
 */
export function canAccessPath(user: User | null, path: string): boolean {
  if (!user) return false
  const held = heldRoles(user)
  
  // Find matching section for this path
  for (const section of Object.values(ADMIN_SECTIONS)) {
    if (path.startsWith(section.path) && section.path !== '/admin') {
      return (section.roles as readonly AdminRole[]).some((r) => held.includes(r))
    }
  }
  
  // Default: allow access to /admin root for all authenticated users
  return true
}

/**
 * One roster record as the sign-in gate reads it (`crm_team_members`).
 */
export interface RosterRecord {
  isActive?: unknown
  role?: unknown
  name?: unknown
  permissions?: unknown
  /** "Sign out everywhere" (security log ADM-3): sessions signed in at or before this moment are refused. ISO string. */
  sessions_valid_after?: unknown
}

export type SignInDecision =
  | { authorized: true; role: AdminRole; name?: string; sessionsValidAfter?: number }
  | {
      authorized: false
      reason: 'not_on_roster' | 'duplicate_roster_records' | 'deactivated' | 'no_role' | 'lookup_failed'
    }

/**
 * The sign-in decision for anyone who is not an owner, given the roster records that carry the address. Pure, so it is
 * tested without Firestore (lib/__tests__/admin-signin-roster.test.ts).
 *
 * The roster is the only source of a role, on every sign-in path (security log ADM-2). Least privilege throughout:
 *  - no record: refused. A workspace address or a Google account proves identity, not membership;
 *  - more than one record for the address: refused, since which one would decide is arbitrary;
 *  - `isActive: false`: refused. Deactivating someone in admin settings keeps them out, whichever way they sign in;
 *  - a role outside ADMIN_ROLES, or none: refused. No role is granted by default, least of all full_admin.
 */
export function decideRosterSignIn(records: RosterRecord[]): SignInDecision {
  if (records.length === 0) return { authorized: false, reason: 'not_on_roster' }
  if (records.length > 1) return { authorized: false, reason: 'duplicate_roster_records' }
  const data = records[0]
  if (data.isActive === false) return { authorized: false, reason: 'deactivated' }
  const role = data.role as AdminRole
  if (!ADMIN_ROLES.includes(role)) return { authorized: false, reason: 'no_role' }
  const name = typeof data.name === 'string' && data.name ? data.name : undefined
  const sessionsValidAfter = sessionsValidAfterOf(data.sessions_valid_after)
  return sessionsValidAfter === undefined ? { authorized: true, role, name } : { authorized: true, role, name, sessionsValidAfter }
}

/**
 * Decide whether an authenticated identity may be issued an admin session.
 *
 * This is THE authorization gate, for the Google callback, the email-and-password sign-in, and the owned-meta service
 * and MCP entries alike. Neither way of proving who someone is says they may administer 434 Media: Firebase Auth is
 * shared across every 434 web project, and a Google account on the workspace domain stays valid for anyone who has
 * been deactivated here.
 *
 * Allowed:
 *  - an owner (ADMIN_OWNER_EMAILS), as a super admin, even with no roster record or Firestore unreachable;
 *  - anyone else only with exactly one ACTIVE `crm_team_members` record holding a valid role, managed in admin
 *    settings. That record's role is the session's role (decideRosterSignIn).
 *
 * The provider does not change the answer. Until ADM-2 a workspace address on Google was let in with no record, past a
 * deactivation, and defaulted to full_admin, even when the roster lookup failed.
 *
 * Fails CLOSED: if the Firestore lookup throws, everyone but the owners is denied.
 */
export async function authorizeAdminSignIn(email: string, _provider: AuthProvider): Promise<SignInDecision> {
  const lower = email.trim().toLowerCase()

  if (isOwnerEmail(lower)) {
    return { authorized: true, role: 'crm_super_admin' }
  }

  try {
    const { getDb } = await import('./firebase-admin')
    // Two is enough to tell one record from several.
    const snap = await getDb()
      .collection('crm_team_members')
      .where('email', '==', lower)
      .limit(2)
      .get()
    return decideRosterSignIn(snap.docs.map((d) => d.data() as RosterRecord))
  } catch (error) {
    console.error('[auth] authorizeAdminSignIn lookup failed; denying:', error)
    return { authorized: false, reason: 'lookup_failed' }
  }
}

/**
 * The roster re-check every session read goes through (lib/session-roster.ts): the same decision as sign-in, reused for
 * up to a minute per address, so a deactivation, removal or role change takes effect on the next request after that
 * minute instead of when the 24-hour cookie expires.
 */
const rosterChecker = createRosterChecker(sessionRosterDecision)

/**
 * The roster decision a session read applies: the sign-in decision, and for an owner, who is admitted without the
 * roster, any "sign out everywhere" cut-off on the owner's roster record (security log ADM-3), so the founder can end a
 * stolen session too. The owner's cut-off is best effort: a failed read admits the owner as before.
 */
async function sessionRosterDecision(email: string): Promise<RosterDecision> {
  const lower = email.trim().toLowerCase()
  if (!isOwnerEmail(lower)) return authorizeAdminSignIn(lower, 'firebase')
  try {
    const { getDb } = await import('./firebase-admin')
    const snap = await getDb().collection('crm_team_members').where('email', '==', lower).limit(2).get()
    const after = snap.size === 1 ? sessionsValidAfterOf((snap.docs[0].data() as RosterRecord).sessions_valid_after) : undefined
    return after === undefined ? { authorized: true, role: 'crm_super_admin' } : { authorized: true, role: 'crm_super_admin', sessionsValidAfter: after }
  } catch (error) {
    console.error('[auth] owner sessions_valid_after lookup failed; admitting the owner:', error)
    return { authorized: true, role: 'crm_super_admin' }
  }
}

/**
 * Forget the cached roster answer for one address on this server instance, after a change to that person's record
 * (sign out everywhere). Other instances pick the change up within ROSTER_RECHECK_MS.
 */
export function forgetRosterDecision(email: string): void {
  rosterChecker.forget(email)
}

/** The signed cookie's session, re-checked against the roster: null if no longer admitted, else the current role. */
async function currentSession(): Promise<{ user: User; expiresAt: Date | null } | null> {
  const cookieStore = await cookies()
  const parsed = parseSessionCookieWithExpiry(cookieStore.get(SESSION_COOKIE)?.value)
  if (!parsed) return null
  // A request another site (or a sibling *.434media.com origin) makes with the cookie is not signed in (ADM-14).
  if (crossSiteRefused(await headers())) {
    console.warn(`[auth] cross-site request with an admin session refused (Sec-Fetch-Site)`)
    return null
  }
  const decision = await rosterChecker.decide(parsed.user.email)
  const user = applyRosterDecision(parsed.user, decision, signedInAt(parsed.expiresAt))
  if (!user) {
    console.warn(`[auth] session for ${parsed.user.email} refused on roster re-check (${'reason' in decision ? decision.reason : 'signed out everywhere'})`)
    return null
  }
  return { user, expiresAt: parsed.expiresAt }
}

export async function getSession(): Promise<User | null> {
  return (await currentSession())?.user ?? null
}

/**
 * The session with its signed expiry, for a re-issue that must keep it (setSession's `keepExpiresAt`). Re-checked like
 * getSession, so a profile edit re-issues the roster's current role and can never revive a deactivated session.
 */
export async function getSessionWithExpiry(): Promise<{ user: User; expiresAt: Date | null } | null> {
  return currentSession()
}

/**
 * Issue the session cookie. A sign-in gets 24 hours. A re-issue of an existing session passes `keepExpiresAt`, the
 * expiry it carried, so the re-issue does not extend it (sessionLifetime).
 */
export async function setSession(user: User, opts: { keepExpiresAt?: Date | null } = {}): Promise<void> {
  const cookieStore = await cookies()
  const lifetime = sessionLifetime(opts.keepExpiresAt)

  const sessionData = {
    user: {
      email: user.email,
      name: user.name,
      picture: user.picture,
      authProvider: user.authProvider,
      role: user.role,
      emailVerified: user.emailVerified === true,
    },
    expiresAt: lifetime.expiresAt,
  }

  // Throws if the secret is missing — a login that can't be signed must fail,
  // not fall back to an unsigned cookie.
  const encodedPayload = Buffer.from(JSON.stringify(sessionData)).toString('base64url')
  const sessionValue = `${encodedPayload}.${signPayload(encodedPayload)}`

  cookieStore.set(SESSION_COOKIE, sessionValue, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: lifetime.maxAge,
    path: '/',
  })
}

export async function clearSession(): Promise<void> {
  const cookieStore = await cookies()
  cookieStore.delete(SESSION_COOKIE)
}

export function workspaceDomain(): string {
  return process.env.WORKSPACE_DOMAIN || '434media.com'
}

export function isWorkspaceEmail(email: string): boolean {
  return email.endsWith(`@${workspaceDomain()}`)
}

/**
 * Whether a Google userinfo (v2) response is a verified account of the workspace itself (security log ADM-9): Google
 * says the address is verified (`verified_email`), the account belongs to the workspace (`hd`), and the address is on
 * the workspace domain. An address merely ending in the domain is not enough. Identity only: the roster still decides
 * admission (authorizeAdminSignIn).
 */
export function isVerifiedWorkspaceGoogleAccount(
  info: { email?: unknown; verified_email?: unknown; hd?: unknown },
  domain: string = workspaceDomain(),
): boolean {
  return (
    info.verified_email === true &&
    info.hd === domain &&
    typeof info.email === 'string' &&
    info.email.toLowerCase().endsWith(`@${domain}`)
  )
}

/**
 * The session to re-issue after a profile edit (security log ADM-13): the same identity, role, provider and verified
 * flag, with only the display name and picture changed. Re-issuing without the role signed the user out.
 */
export function withProfileChanges(session: User, changes: { name: string; picture?: string | null }): User {
  const { email, authProvider, role, emailVerified } = session
  return { email, name: changes.name, picture: changes.picture || undefined, authProvider, role, emailVerified }
}

/**
 * Cheap per-request sanity check on an already-verified session.
 *
 * This is NOT the authorization decision — `authorizeAdminSignIn` is, and it
 * runs once at login. By the time a route calls this, two things already hold:
 * the cookie carried a valid HMAC (so we minted it), and we only mint sessions
 * for owners and active roster members.
 *
 * It previously read `return !!email` while its docstring claimed Firebase
 * Console membership was an effective allowlist. It wasn't — the Console is
 * shared across every 434 web project — so this was the check that let a
 * partner-site account through. The real gate now lives at issuance; this
 * remains as a defensive non-null guard for the ~63 routes that call it.
 */
export function isAuthorizedAdmin(email: string): boolean {
  return !!email && email.includes('@')
}

/**
 * Async super-admin check. Reads the `role` field from `crm_team_members`
 * in Firestore. An owner (ADMIN_OWNER_EMAILS) is a super admin whatever
 * the roster says, including when the Firestore lookup fails.
 *
 * Server-side only — uses firebase-admin SDK.
 */
export async function isCrmSuperAdmin(email?: string | null): Promise<boolean> {
  if (!email) return false
  const lower = email.toLowerCase()
  if (isOwnerEmail(lower)) return true
  try {
    // Lazy import to keep this auth lib usable from edge runtime contexts
    const { getDb } = await import('./firebase-admin')
    const snap = await getDb()
      .collection('crm_team_members')
      .where('email', '==', lower)
      .limit(1)
      .get()
    if (snap.empty) return false
    return rosterIsSuperAdmin(snap.docs[0].data() as RosterRecord)
  } catch (error) {
    console.error('[auth] isCrmSuperAdmin Firestore lookup failed; owners only:', error)
    return isOwnerEmail(lower)
  }
}

/**
 * The content permission (founder, 2026-10-19: the person who runs a brand's posts "needs to be able to create,
 * approve and schedule, full loop"). A team member whose `crm_team_members.permissions` includes "content" may use
 * the Create table (Human+, Run job), approve or reject content, and schedule and publish it, whatever their role;
 * their role still governs the rest of the Admin. Super-admins have it always. Recovery confirmations on the publisher
 * and connecting Canva stay super-admin only. Read from Firestore on every call; a failed lookup grants nothing beyond
 * the owners.
 */
export const CONTENT_PERMISSION = 'content'

/**
 * Super-admin powers from a roster record: the `crm_super_admin` role on an ACTIVE record (security log ADM-8).
 * Deactivating a super admin in admin settings removes these powers at once, even inside a session that is still open.
 * Pure, so it is tested without Firestore (lib/__tests__/admin-small-findings.test.ts). Owners are decided before this.
 */
export function rosterIsSuperAdmin(data: RosterRecord): boolean {
  return data.isActive !== false && data.role === 'crm_super_admin'
}

/** The content permission from a roster record: an active super admin, or an active member holding "content". */
export function rosterCanRunContent(data: RosterRecord): boolean {
  if (data.isActive === false) return false
  if (data.role === 'crm_super_admin') return true
  return Array.isArray(data.permissions) && data.permissions.includes(CONTENT_PERMISSION)
}
export async function canRunContent(email?: string | null): Promise<boolean> {
  if (!email) return false
  const lower = email.toLowerCase()
  if (isOwnerEmail(lower)) return true
  try {
    // One read answers both: a super-admin by role (as isCrmSuperAdmin), or an active member holding "content".
    const { getDb } = await import('./firebase-admin')
    const snap = await getDb().collection('crm_team_members').where('email', '==', lower).limit(1).get()
    if (snap.empty) return false
    return rosterCanRunContent(snap.docs[0].data() as RosterRecord)
  } catch (error) {
    console.error('[auth] canRunContent Firestore lookup failed:', error)
    return false
  }
}

/**
 * The deals permission (TSK-179; founder, 2026-12-27: staff allowed to make deals should "understand how close they were
 * to an overall goal"). A team member whose `crm_team_members.permissions` includes "deals" is sent each brand's yearly
 * goal, the whole percent of it won this year, and what their own deals won (lib/deal-goals.ts). It shows nobody else's
 * amounts and changes nothing about who may create or edit a deal.
 *
 * Held by explicit grant only, unlike the content permission above: a role grants nothing (founder, 2026-11-30, as for the
 * connector's skills, lib/connector-434/permissions.ts), so a super admin or a configured owner needs the grant too. Read
 * from Firestore on every call; no record, two records for one address or a failed lookup grants nothing.
 */
export const DEALS_PERMISSION = 'deals'

/** The deals permission from a roster record: an active member whose permissions name it, whatever their role. */
export function rosterCanMakeDeals(data: RosterRecord): boolean {
  return data.isActive !== false && Array.isArray(data.permissions) && data.permissions.includes(DEALS_PERMISSION)
}
export async function canMakeDeals(email?: string | null): Promise<boolean> {
  if (!email) return false
  try {
    const { getDb } = await import('./firebase-admin')
    const snap = await getDb().collection('crm_team_members').where('email', '==', email.toLowerCase()).limit(2).get()
    return snap.size === 1 && rosterCanMakeDeals(snap.docs[0].data() as RosterRecord)
  } catch (error) {
    console.error('[auth] canMakeDeals Firestore lookup failed:', error)
    return false
  }
}

/**
 * Roles permitted to trigger OUTBOUND sends (Resend) on a user's behalf.
 * `crm_only` and `intern` can draft, not send.
 *
 * `intern` was temporarily included for the outreach-motion QA period (single
 * send + 3-email sequence enroll). That period is over and it has been removed,
 * restoring the draft-only posture — which also re-closes `requireFullAdmin`
 * below, since that guard is expressed in terms of this list.
 */
export const SEND_CAPABLE_ROLES: AdminRole[] = ['crm_super_admin', 'full_admin']

export function canSend(role?: AdminRole | null): boolean {
  return !!role && SEND_CAPABLE_ROLES.includes(role)
}

/**
 * Guard for outbound-send API routes (anything that calls Resend for a user).
 * Returns the session when the caller may send, otherwise an error to 4xx on.
 *
 * Blocks `crm_only` and `intern` sessions from firing 1:1 sends. Staff send with
 * a `full_admin` roster role. A super admin always passes via the Firestore-backed
 * check — even on a stale session role — so the owners are never locked out.
 */
export async function requireSendCapable(): Promise<
  { session: User } | { error: string; status: 401 | 403 }
> {
  const session = await getSession()
  if (!session) return { error: 'Unauthorized', status: 401 }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: 'Forbidden: Admin access required', status: 403 }
  }
  if (canSend(session.role) || (await isCrmSuperAdmin(session.email))) {
    return { session }
  }
  return {
    error: 'Forbidden: your role can draft but not send email. Ask an admin to send this.',
    status: 403,
  }
}

/**
 * Guard for operator-only API routes (cohort/sponsor/program management, etc.).
 * Allows full_admin + super admins; blocks crm_only and intern. Same role set as
 * sends/publishes, named for intent at the call site.
 */
export async function requireFullAdmin(): Promise<
  { session: User } | { error: string; status: 401 | 403 }
> {
  const session = await getSession()
  if (!session) return { error: 'Unauthorized', status: 401 }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: 'Forbidden: Admin access required', status: 403 }
  }
  if (canSend(session.role) || (await isCrmSuperAdmin(session.email))) {
    return { session }
  }
  return { error: 'Forbidden: full admin access required', status: 403 }
}

/**
 * Whether a signed-in session holds full-admin powers (the role matrix, lib/admin-roles.ts): a full_admin or super admin
 * role, or a super admin by the roster even on a stale role, as requireFullAdmin decides. For handlers that let
 * crm_only and interns act on their own records and full admins on anyone's.
 */
export async function hasFullAdmin(session: User): Promise<boolean> {
  return canSend(session.role) || (await isCrmSuperAdmin(session.email))
}

/**
 * Guard for any authenticated admin — INCLUDING interns / crm_only. Use for read
 * endpoints and intern-authorable surfaces (cohort board tasks, painpoints,
 * leads). Pair with requireFullAdmin for operator-only mutations.
 */
export async function requireAdmin(): Promise<
  { session: User } | { error: string; status: 401 | 403 }
> {
  const session = await getSession()
  if (!session) return { error: 'Unauthorized', status: 401 }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: 'Forbidden: Admin access required', status: 403 }
  }
  return { session }
}

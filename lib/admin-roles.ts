import type { AdminRole } from "./session-cookie"

/**
 * The admin role matrix (security log ADM-5 and ADM-6; founder decision 2026-12-08 on Entry 63, item F7).
 *
 * Pure and free of server imports, so the browser guard (components/AdminRoleGuard.tsx), the server page gate
 * (lib/admin-page-gate.ts) and the API routes read one table and cannot drift apart.
 *
 *  - Destructive, external and paid actions: full admins and super admins only (requireFullAdmin in lib/auth.ts).
 *  - crm_only and interns: read, create and edit, and delete only their OWN tasks, leads and cohort tasks
 *    (ownsRecord below). Reassigning a record they do not own is refused, so delete cannot be reached by taking it over.
 *  - Pages: ADMIN_PAGE_ROLES. A super admin holds every role.
 *
 * The roles of every API handler are listed in lib/__tests__/admin-route-roles.test.ts, which fails when a handler is
 * added on plain requireAdmin without a reason.
 */

export type { AdminRole }

/** Roles that may delete, push to Mailchimp and spend Apollo or model credits. */
export const FULL_ADMIN_ROLES: readonly AdminRole[] = ["crm_super_admin", "full_admin"]

export function isFullAdminRole(role?: AdminRole | null): boolean {
  return !!role && FULL_ADMIN_ROLES.includes(role)
}

/** The roles a session holds: a super admin holds every role. */
export function heldRoles(role?: AdminRole | null): AdminRole[] {
  const r = role || "crm_only"
  return r === "crm_super_admin" ? ["crm_super_admin", "full_admin", "crm_only", "intern"] : [r]
}

const ALL: readonly AdminRole[] = ["full_admin", "crm_only", "intern"]
const FULL: readonly AdminRole[] = ["full_admin"]
const FULL_INTERN: readonly AdminRole[] = ["full_admin", "intern"]
const FULL_CRM: readonly AdminRole[] = ["full_admin", "crm_only"]
const SUPER: readonly AdminRole[] = ["crm_super_admin"]

/**
 * Who may open each admin page, by path. The longest matching path wins; a path matches itself and anything below it
 * (`/admin/blog` matches `/admin/blog/preview/x`, not `/admin/blog-x`). "founder" pages are gated by the founder guard
 * (lib/founder-guard.ts) in the page itself, which is stricter than any role.
 *
 * Every entry that is not open to all roles has a server gate: a layout.tsx in that folder calling gateAdminPage with
 * the same path (enforced by lib/__tests__/admin-route-roles.test.ts).
 */
export const ADMIN_PAGE_ROLES: Record<string, readonly AdminRole[] | "founder"> = {
  "/admin": ALL,
  "/admin/agents": "founder",
  "/admin/analytics": FULL_INTERN,
  "/admin/analytics-instagram": FULL_INTERN,
  "/admin/analytics-portfolio": FULL_INTERN,
  "/admin/analytics-web": FULL_INTERN,
  "/admin/audiences": FULL_INTERN,
  "/admin/blog": FULL,
  "/admin/brand": FULL_CRM,
  "/admin/brands": FULL_CRM,
  "/admin/deck": FULL_INTERN,
  "/admin/events": FULL,
  "/admin/feed-form": FULL_INTERN,
  "/admin/feed-form/preview": FULL,
  "/admin/finance": "founder",
  "/admin/leads/import-partner-list": FULL_CRM,
  "/admin/opportunities/settings": SUPER,
  "/admin/people/cleanup": "founder",
  "/admin/project-management": FULL,
  "/admin/sops": FULL_INTERN,
}

/** The ADMIN_PAGE_ROLES key that governs a path: the longest one that matches. */
export function adminPageKey(path: string): string | null {
  const clean = path.split(/[?#]/)[0].replace(/\/+$/, "") || "/"
  let best: string | null = null
  for (const key of Object.keys(ADMIN_PAGE_ROLES)) {
    if ((clean === key || clean.startsWith(key + "/")) && (!best || key.length > best.length)) best = key
  }
  return best
}

/** The roles that may open a page. Outside /admin, or a founder page: null (not decided here). */
export function adminPageRoles(path: string): readonly AdminRole[] | null {
  const key = adminPageKey(path)
  if (!key) return null
  const roles = ADMIN_PAGE_ROLES[key]
  return roles === "founder" ? null : roles
}

/** Whether a role may open an admin page. A founder page is never opened by role alone. */
export function canOpenAdminPage(role: AdminRole | null | undefined, path: string): boolean {
  const key = adminPageKey(path)
  if (!key) return false
  const roles = ADMIN_PAGE_ROLES[key]
  if (roles === "founder") return false
  const held = heldRoles(role)
  return roles.some((r) => held.includes(r))
}

/**
 * A person as a record's owner fields can name them: their sign-in address, and the name the roster alone gives them
 * (recordOwnerOf, lib/firestore-team-members.ts). A session is not one: its name is whatever the person chose.
 */
export interface RecordOwner {
  email: string
  rosterName: string | null
}

/**
 * Whether a record is the caller's own: one of its owner fields (assigned_to, secondary assignees, created_by) names the
 * caller, by email or by roster name, ignoring case and surrounding spaces. CRM records name people either way: tasks
 * by display name, leads and cohort tasks by email.
 */
export function ownsRecord(who: RecordOwner, ...owners: unknown[]): boolean {
  const mine = new Set(
    [who.email, who.rosterName].filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim().toLowerCase()),
  )
  if (mine.size === 0) return false
  const values = owners.flatMap((o) => (Array.isArray(o) ? o : [o]))
  return values.some((v) => typeof v === "string" && mine.has(v.trim().toLowerCase()))
}

/**
 * Whether an update changes any of the named fields of a record: a field is changed when the update carries it with a
 * value different from the record's. Clients send whole records on save, so an unchanged owner field is not a change.
 */
export function changesAny(existing: Record<string, unknown> | null | undefined, updates: Record<string, unknown>, fields: string[]): boolean {
  const norm = (v: unknown) => JSON.stringify(v ?? null)
  return fields.some((f) => Object.prototype.hasOwnProperty.call(updates, f) && norm(updates[f]) !== norm(existing?.[f]))
}

/** The owner fields of a CRM task, a lead and a cohort task. */
export const TASK_OWNER_FIELDS = ["assigned_to", "secondary_assigned_to", "created_by"]
export const LEAD_OWNER_FIELDS = ["assigned_to", "created_by"]

/**
 * Fields of a CRM task that only the system writes. PUT /api/admin/crm/tasks refuses each by name, so no admin role can
 * rewrite them (To do hand-off fix, plan 2a). `source` comes first: Polí's own-row rules key on it. Then the marks each
 * writer stamps: the security check (`security`), the connector (`connector`, and `closed`, `sent`, `reply_draft` from
 * close_task, log_sent_email and save_draft), who and when (`created_by`, `created_at`), Polí (`poli`), the skill scout
 * (`scout`, keyed on by Polí's skip), the reference store (`ref`, `from_ref`) and the pilot migration (`pilot_task_id`,
 * `pilot_created_at`, `migrated_at`, which its rollback reads). `created_by` stays in TASK_OWNER_FIELDS for the
 * ownership check; a PUT just never writes it.
 */
export const TASK_SYSTEM_FIELDS = [
  "source", "security", "connector", "closed", "sent", "reply_draft", "created_by", "created_at",
  "poli", "scout", "ref", "from_ref", "pilot_task_id", "pilot_created_at", "migrated_at",
]

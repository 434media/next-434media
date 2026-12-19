import type { AdminRole } from "../session-cookie"

/**
 * The staging walkthrough's test accounts (TSK-86): one per admin role, and one verified account with no roster record,
 * which the admin must refuse. They exist on c434-staging only, made by scripts/staging/accounts.ts, which the founder
 * runs in Cloud Shell. The walkthrough (e2e/walkthrough) signs in with them on each pull request's preview.
 *
 * No address or password is in this repository. Both come from the environment: in Cloud Shell, typed at the script's
 * hidden prompt; in GitHub Actions, from the `staging-walkthrough` environment's secrets, under the names below. This
 * file holds only what is safe to publish: each account's role, its display name and its roster record's id.
 *
 * The display names are load-bearing. A record's owner fields name people by email or by roster name (ownsRecord in
 * lib/admin-roles.ts), so the walkthrough seed (lib/staging/walkthrough-seed.ts) assigns each narrow role's own records
 * to its name here, and
 * the walkthrough can act on "its own" record without any address being written down.
 */

export const WALKTHROUGH_MARK = "staging-walkthrough"

export type WalkthroughKey = "super" | "full" | "crm" | "intern" | "unrostered"

export interface WalkthroughAccount {
  key: WalkthroughKey
  /** The roster role, or null for the account that has no roster record. */
  role: AdminRole | null
  /** The roster name, which is also the session's display name. */
  name: string
  /** The roster record's document id in crm_team_members, or null when there is none. */
  rosterId: string | null
  /** Environment variable (and GitHub secret) that holds the account's address. */
  emailEnv: string
  /** Environment variable (and GitHub secret) that holds the account's password. */
  passwordEnv: string
}

export const WALKTHROUGH_ACCOUNTS: readonly WalkthroughAccount[] = [
  { key: "super", role: "crm_super_admin", name: "Walkthrough Super Admin", rosterId: "seed-walk-super", emailEnv: "STAGING_WALK_SUPER_EMAIL", passwordEnv: "STAGING_WALK_SUPER_PASSWORD" },
  { key: "full", role: "full_admin", name: "Walkthrough Full Admin", rosterId: "seed-walk-full", emailEnv: "STAGING_WALK_FULL_EMAIL", passwordEnv: "STAGING_WALK_FULL_PASSWORD" },
  { key: "crm", role: "crm_only", name: "Walkthrough CRM Only", rosterId: "seed-walk-crm", emailEnv: "STAGING_WALK_CRM_EMAIL", passwordEnv: "STAGING_WALK_CRM_PASSWORD" },
  { key: "intern", role: "intern", name: "Walkthrough Intern", rosterId: "seed-walk-intern", emailEnv: "STAGING_WALK_INTERN_EMAIL", passwordEnv: "STAGING_WALK_INTERN_PASSWORD" },
  { key: "unrostered", role: null, name: "Walkthrough Unrostered", rosterId: null, emailEnv: "STAGING_WALK_UNROSTERED_EMAIL", passwordEnv: "STAGING_WALK_UNROSTERED_PASSWORD" },
]

export function walkthroughAccount(key: WalkthroughKey): WalkthroughAccount {
  const a = WALKTHROUGH_ACCOUNTS.find((x) => x.key === key)
  if (!a) throw new Error(`No walkthrough account "${key}"`)
  return a
}

/** Passwords are held by CI, so they are long: a generated 20-character password passes. */
export const WALKTHROUGH_PASSWORD_MIN = 16

/** Why an address or password typed for an account cannot be used, or null when it can. Never echoes the value. */
export function credentialProblem(kind: "email" | "password", value: string): string | null {
  if (kind === "email") {
    const v = value.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return "is not an email address"
    return null
  }
  if (value.length < WALKTHROUGH_PASSWORD_MIN) return `must be at least ${WALKTHROUGH_PASSWORD_MIN} characters`
  if (/\s/.test(value)) return "must not contain spaces"
  return null
}

/** The roster record for an account, as authorizeAdminSignIn (lib/auth.ts) reads it: exactly one active record. */
export function walkthroughRosterRecord(account: WalkthroughAccount, email: string, iso: string): Record<string, unknown> {
  if (!account.role || !account.rosterId) throw new Error(`The ${account.key} account has no roster record`)
  return {
    seed: WALKTHROUGH_MARK,
    name: account.name,
    email: email.trim().toLowerCase(),
    role: account.role,
    isActive: true,
    created_at: iso,
    updated_at: iso,
  }
}

/** Removes terminal escape sequences (CSI and SS3) and any stray ESC from typed input. */
export function stripEscapes(input: string): string {
  return input.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\u001bO[@-~]/g, "").replace(/\u001b/g, "")
}

/** Which of Auth and Firestore this run writes to: both emulated, or both real. Mixed is refused. */
export function emulatorTarget(env: Record<string, string | undefined>, project: string): string {
  const auth = Boolean(env.FIREBASE_AUTH_EMULATOR_HOST)
  const store = Boolean(env.FIRESTORE_EMULATOR_HOST)
  if (auth !== store) {
    throw new Error(
      `Only the ${auth ? "Auth" : "Firestore"} emulator is set, so ${auth ? "Firestore" : "Auth"} would be the real ${project}. ` +
        "Set both FIREBASE_AUTH_EMULATOR_HOST and FIRESTORE_EMULATOR_HOST, or neither. Nothing was written.",
    )
  }
  return auth ? `the Auth and Firestore emulators, project ${project}` : `project ${project} (real Auth and Firestore)`
}

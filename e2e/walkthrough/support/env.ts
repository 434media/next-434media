import { tmpdir } from "node:os"
import { join } from "node:path"
import { WALKTHROUGH_ACCOUNTS, walkthroughAccount, type WalkthroughKey } from "../../../lib/staging/walkthrough-accounts"

/**
 * What the walkthrough reads from its environment (TSK-86). The values live only in the GitHub environment
 * `staging-walkthrough` and in the founder's LastPass item; nothing here holds one, and no message here prints one.
 *
 *  - WALKTHROUGH_BASE_URL: the preview to walk, from the deployment_status event. It must be a Vercel preview of this
 *    project; anything else stops the run before a request is made.
 *  - VERCEL_AUTOMATION_BYPASS_SECRET: Vercel's Protection Bypass for Automation, sent only to the preview's own origin.
 *  - STAGING_WALK_<KEY>_EMAIL and _PASSWORD for each account in lib/staging/walkthrough-accounts.ts.
 */

/** The roster accounts the journeys walk as; the unrostered one only tries to sign in. */
export const SIGNED_IN: readonly WalkthroughKey[] = ["super", "full", "crm", "intern"]

/**
 * A preview of this project: next-434media-<hash>-434media.vercel.app, or its branch alias
 * next-434media-git-<branch>-434media.vercel.app. Production's own next-434media.vercel.app does not match.
 */
export const PREVIEW_ORIGIN = /^https:\/\/next-434media-[a-z0-9-]+-434media\.vercel\.app$/

/** The main branch's alias matches the preview shape but serves production (the project's domains, 2026-12-18). */
const PRODUCTION_ALIASES = new Set(["https://next-434media-git-main-434media.vercel.app"])

export function previewOrigin(): string {
  const raw = (process.env.WALKTHROUGH_BASE_URL ?? "").trim().replace(/\/+$/, "")
  if (!PREVIEW_ORIGIN.test(raw) || PRODUCTION_ALIASES.has(raw)) {
    throw new Error("WALKTHROUGH_BASE_URL must be a Vercel preview of this project (https://next-434media-<id>-434media.vercel.app)")
  }
  return raw
}

export function bypassSecret(): string | undefined {
  return process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim() || undefined
}

export interface Credentials {
  email: string
  password: string
}

export function credentials(key: WalkthroughKey): Credentials {
  const account = walkthroughAccount(key)
  const email = process.env[account.emailEnv]?.trim()
  const password = process.env[account.passwordEnv]
  if (!email) throw new Error(`${account.emailEnv} is not set`)
  if (!password) throw new Error(`${account.passwordEnv} is not set`)
  return { email, password }
}

/** The names of the settings the run needs that are missing. Names only, never values. */
export function missingSettings(): string[] {
  const names = ["WALKTHROUGH_BASE_URL", "VERCEL_AUTOMATION_BYPASS_SECRET", ...WALKTHROUGH_ACCOUNTS.flatMap((a) => [a.emailEnv, a.passwordEnv])]
  return names.filter((n) => !process.env[n]?.trim())
}

/**
 * Where the run keeps its sessions and results: the runner's temporary folder, never the Playwright output folder or
 * an uploaded artifact. A saved session is a signed-in cookie.
 */
export function stateDir(): string {
  return process.env.WALKTHROUGH_STATE_DIR || join(tmpdir(), "434-walkthrough")
}

export function sessionFile(key: WalkthroughKey): string {
  return join(stateDir(), `session-${key}.json`)
}

export function resultsFile(): string {
  return join(stateDir(), "results.jsonl")
}

/** Replaces every credential the run holds with a placeholder, so an error message cannot carry one into a log. */
export function redact(text: string): string {
  let out = text
  const secrets = [bypassSecret(), ...WALKTHROUGH_ACCOUNTS.flatMap((a) => [process.env[a.emailEnv]?.trim(), process.env[a.passwordEnv]])]
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("[redacted]")
  return out
}

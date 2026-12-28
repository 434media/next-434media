import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

/**
 * Can this preview be walked at all? (TSK-152) The `find-staging` job of .github/workflows/staging-walkthrough.yml runs
 * this before anything is installed, and the `walk` job runs only when it says yes. GitHub then shows `walk` as Skipped,
 * so a run that never reached staging is neither a pass nor a red check that looks like a fault in the change.
 *
 * It asks the staging seed route, signed out, as global-setup.ts does. "Not reached" is no answer at all, or one that did
 * not come from a working preview on staging: Vercel's own sign-in door, a deployment Vercel says is gone or paused, or a
 * 503. Any other wrong answer (the app's own 404, a 500, a timeout inside the app) may be the change's own fault, so the
 * walk goes ahead, stops in its setup and shows red with the reason.
 *
 * Plain JavaScript with no imports from the project, so it runs on the runner's Node with nothing installed.
 */

/** The same shape as PREVIEW_ORIGIN in support/env.ts (support.test.ts holds the two together). */
export const PREVIEW_ORIGIN = /^https:\/\/next-434media-[a-z0-9]{9}-434media\.vercel\.app$/

const TRIES = 5
const WAIT_MS = 15_000
const TIMEOUT_MS = 20_000

/**
 * Why staging was not reached, or null when the walk should run.
 * `fromApp` is true when the body is this app's own JSON error, which Vercel's sign-in door never sends. `vercelError` is
 * Vercel's x-vercel-error header: DEPLOYMENT_* is about the deployment itself, FUNCTION_* and the rest about its code.
 * @param {{ status: number, fromApp: boolean, vercelError: string } | null} answer null when there was no answer
 * @returns {string | null}
 */
export function notReached(answer) {
  if (!answer) return "the preview did not answer"
  if (/^DEPLOYMENT_[A-Z_]+$/.test(answer.vercelError)) return `Vercel says the preview is not there to walk (${answer.vercelError})`
  if (answer.status === 503) return "the preview answered 503: it is paused, or not connected to staging"
  const door = answer.status === 401 || answer.status === 403 || (answer.status >= 300 && answer.status < 400)
  if (door && !answer.fromApp) return `Vercel's preview protection answered ${answer.status}, before the site itself`
  return null
}

/**
 * One signed-out request to the seed route. The bypass goes to the preview's own origin only: no redirect is followed.
 * @param {string} origin
 * @param {string} bypass
 * @returns {Promise<{ status: number, fromApp: boolean, vercelError: string } | null>}
 */
export async function ask(origin, bypass) {
  try {
    const res = await fetch(`${origin}/api/admin/staging/seed`, {
      headers: { "x-vercel-protection-bypass": bypass },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const body = await res.json().catch(() => null)
    return { status: res.status, fromApp: typeof body?.error === "string", vercelError: res.headers.get("x-vercel-error") ?? "" }
  } catch {
    // Dropped, not printed: a request error can carry the header it was sent with.
    return null
  }
}

async function main() {
  const origin = (process.env.WALKTHROUGH_BASE_URL ?? "").trim().replace(/\/+$/, "")
  /** @type {string | null} */
  let reason = "the deployment's address is not a preview of this project"
  if (PREVIEW_ORIGIN.test(origin)) {
    for (let i = 0; i < TRIES; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, WAIT_MS))
      reason = notReached(await ask(origin, process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim() ?? ""))
      if (!reason) break
      console.log(`try ${i + 1} of ${TRIES}: ${reason}`)
    }
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${reason === null}\n`)
  if (reason === null) return console.log("the preview answered: the walk can run")
  console.log(`::warning title=Staging walkthrough not run::Staging could not be reached: ${reason}. No page was checked.`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Staging walkthrough: not run\n\nStaging could not be reached: ${reason}. No page was checked, so this is neither a pass nor a failure. To try again, re-run all jobs.\n`,
    )
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()

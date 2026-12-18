import type { BrowserContext } from "@playwright/test"
import { blockedBy } from "./blocklist"

/** A request the guard stopped. A write is a finding; a read a page makes on load is held back and noted. */
export interface Held {
  method: string
  path: string
  why: string
  write: boolean
}

/** Analytics and ad pixels: a walkthrough visit is not a visitor. Stopped quietly. */
const TRACKERS = /(^|\.)(google-analytics\.com|googletagmanager\.com|doubleclick\.net|facebook\.com|facebook\.net|connect\.facebook\.net|analytics\.tiktok\.com|clarity\.ms)$/

/**
 * Puts the walkthrough's guard on a browser context (TSK-86). On the preview's own origin it adds the Vercel bypass
 * header and stops any request the block list names; the bypass never goes to another origin, so Firebase and Google
 * do not see it. Trackers are stopped on every origin.
 */
export async function guardContext(
  context: BrowserContext,
  opts: { origin: string; bypass?: string; onHeld: (held: Held) => void },
): Promise<void> {
  await context.route("**/*", async (route) => {
    const request = route.request()
    let url: URL
    try {
      url = new URL(request.url())
    } catch {
      return route.continue()
    }
    if (TRACKERS.test(url.hostname)) return route.abort("blockedbyclient")
    if (url.origin !== opts.origin) return route.continue()
    const rule = blockedBy(request.method(), url.pathname)
    if (rule) {
      const method = request.method().toUpperCase()
      opts.onHeld({ method, path: url.pathname, why: rule.why, write: method !== "GET" && method !== "HEAD" && method !== "OPTIONS" })
      return route.abort("blockedbyclient")
    }
    if (!opts.bypass) return route.continue()
    return route.continue({ headers: { ...request.headers(), "x-vercel-protection-bypass": opts.bypass } })
  })
}

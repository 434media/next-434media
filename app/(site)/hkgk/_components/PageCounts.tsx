"use client"

import { useEffect } from "react"

/**
 * Page counts on the HKGK pages: Vercel Web Analytics, and nothing else.
 *
 * The founder's ruling (2026-12-13): the pages are rolled out to adults, as the
 * driver for the workshop, and their traffic is measured. Because the copy still
 * speaks to students, the count is Vercel's own and no third-party tracker loads
 * here (/hkgk stays in UNTRACKED_PREFIXES, lib/tracking-scope.ts):
 *  - The script is first-party, served by Vercel at /_vercel/insights/script.js
 *    because Web Analytics is on for the project, so the CSP's 'self' covers it.
 *  - It sets no cookie and stores nothing in the browser: it writes localStorage
 *    only when told who a visitor is ("identify" or "group"), which nothing here
 *    does, and its cookie mode is opt-in ("enableCookie"), which nothing here
 *    turns on. Vercel tells visitors apart by a hash of the request that it
 *    discards after 24 hours.
 *
 * What is counted: each visit to an HKGK page (path, referrer, country, device),
 * and each click on the workshop email, as the custom event "Workshop email".
 * Read them in the project's Analytics tab or through the Vercel API.
 *
 * Only /hkgk is counted. Once loaded, the script keeps watching page changes
 * after a visitor moves on to the rest of the site, so beforeSend drops every
 * event whose path is outside /hkgk.
 *
 * To stop counting, remove <PageCounts /> from ../layout.tsx.
 */
const SCRIPT_SRC = "/_vercel/insights/script.js"
const SCOPE = "/hkgk"
/** Put on a link to count clicks on it; the value is the event's name (Workshop.tsx). */
const COUNT_ATTRIBUTE = "data-count"

type VercelEvent = { url: string }
type VercelAnalytics = (command: string, payload?: unknown) => void

declare global {
  interface Window {
    va?: VercelAnalytics
    vaq?: unknown[][]
  }
}

function inScope(url: string): boolean {
  const path = new URL(url, window.location.origin).pathname
  return path === SCOPE || path.startsWith(SCOPE + "/")
}

export function PageCounts() {
  useEffect(() => {
    // The script replays this queue when it loads, so beforeSend is in place
    // before it sends the first page view.
    window.va =
      window.va ??
      ((...args: unknown[]) => {
        ;(window.vaq = window.vaq ?? []).push(args)
      })

    if (!document.querySelector(`script[src="${SCRIPT_SRC}"]`)) {
      window.va("beforeSend", (event: VercelEvent) => (inScope(event.url) ? event : null))
      const script = document.createElement("script")
      script.src = SCRIPT_SRC
      script.defer = true
      document.head.appendChild(script)
    }

    const onClick = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest(`[${COUNT_ATTRIBUTE}]`) : null
      const name = link?.getAttribute(COUNT_ATTRIBUTE)
      if (name) window.va?.("event", { name })
    }
    document.addEventListener("click", onClick)
    return () => document.removeEventListener("click", onClick)
  }, [])

  return null
}

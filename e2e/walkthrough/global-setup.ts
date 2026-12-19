import { mkdirSync, rmSync } from "node:fs"
import { chromium, request } from "@playwright/test"
import { RoleApi, sendSafely } from "./support/api"
import { guardContext } from "./support/browser"
import { bypassSecret, credentials, missingSettings, previewOrigin, sessionFile, SIGNED_IN, stateDir } from "./support/env"
import { signIn } from "./support/session"

/**
 * Before any journey (TSK-86):
 *  1. stops unless every setting is present and the deployment is a preview of this project on staging, checked with a
 *     signed-out request: anywhere but a preview, the staging seed route answers 404 before reading anything;
 *  2. signs each roster account in through the admin's own form and keeps its session in the runner's temporary folder;
 *  3. seeds staging as the super admin (POST /api/admin/staging/seed), which resets every walkthrough record.
 */
export default async function globalSetup(): Promise<void> {
  const missing = missingSettings()
  if (missing.length) throw new Error(`the walkthrough is missing ${missing.join(", ")}`)
  const origin = previewOrigin()
  const bypass = bypassSecret()

  rmSync(stateDir(), { recursive: true, force: true })
  mkdirSync(stateDir(), { recursive: true })

  const anon = await request.newContext({ baseURL: origin, extraHTTPHeaders: bypass ? { "x-vercel-protection-bypass": bypass } : {} })
  try {
    const status = (await sendSafely(anon, "/api/admin/staging/seed", { method: "GET", failOnStatusCode: false, maxRedirects: 0 })).status()
    if (status === 404) throw new Error(`${origin} is not a preview on staging (the staging seed route answered 404)`)
    if (status !== 401) throw new Error(`${origin}: the staging seed route answered ${status} to a signed-out request, not 401`)
  } finally {
    await anon.dispose()
  }

  const browser = await chromium.launch()
  try {
    for (const key of SIGNED_IN) {
      const context = await browser.newContext()
      await guardContext(context, { origin, bypass, onHeld: () => {} })
      const page = await context.newPage()
      const result = await signIn(page, origin, credentials(key))
      if (!result.ok) throw new Error(`the ${key} account could not sign in: ${result.message}`)
      await context.storageState({ path: sessionFile(key) })
      await context.close()
    }
  } finally {
    await browser.close()
  }

  const api = await RoleApi.open("super")
  try {
    const seeded = await api.call("POST", "/api/admin/staging/seed")
    if (seeded.status !== 200) throw new Error(`seeding staging answered ${seeded.status}`)
  } finally {
    await api.close()
  }
}

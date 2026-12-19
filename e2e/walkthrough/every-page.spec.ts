import { expect, test } from "@playwright/test"
import { ADMIN_AREAS } from "../../lib/admin-feature-map"
import { canOpenAdminPage } from "../../lib/admin-roles"
import { walkthroughAccount } from "../../lib/staging/walkthrough-accounts"
import { RoleApi, sendSafely } from "./support/api"
import { guardContext } from "./support/browser"
import { bypassSecret, credentials, previewOrigin, redact, sessionFile } from "./support/env"
import { NOT_AUTHORIZED, signIn } from "./support/session"
import { area, recordRow, SIGNED_IN } from "./support/walk"

/**
 * What holds on every page (TSK-86): the sidebar offers each account no page it would be refused; an account that is not
 * on the roster cannot sign in; and the admin API answers someone signed out with 401.
 */

const AREA = area("every-page")

/** The pages a sidebar link leads to: each walked area's main page. */
const LINKED = ADMIN_AREAS.filter((a) => a.sidebar && a.pages.length).map((a) => a.pages[0])

test.describe(AREA.label, () => {
  for (const key of SIGNED_IN) {
    test(`${key}: the sidebar`, async ({ browser }, testInfo) => {
      const role = walkthroughAccount(key).role!
      const origin = previewOrigin()
      const context = await browser.newContext({ storageState: sessionFile(key), baseURL: origin })
      await guardContext(context, { origin, bypass: bypassSecret(), onHeld: () => {} })
      const page = await context.newPage()
      const problems: string[] = []
      try {
        await page.goto("/admin/todo", { waitUntil: "domcontentloaded" })
        await page.locator("aside nav").first().waitFor({ state: "visible", timeout: 30_000 })
        const hrefs = await page.locator("aside a[href^='/admin']").evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""))
        const shown = new Set(hrefs.map((h) => h.split(/[?#]/)[0]))
        const offered = LINKED.filter((p) => shown.has(p) && !canOpenAdminPage(role, p))
        const problem = offered.length ? `links to pages it is refused: ${offered.join(", ")}` : null
        recordRow({ area: AREA.id, role: key, check: "sidebar offers only pages it may open", expected: "none refused", outcome: problem ? "fail" : "pass", detail: problem ?? undefined, attempt: testInfo.retry })
        if (problem) problems.push(problem)
        const todo = shown.has("/admin/todo") ? null : "no link to To do"
        recordRow({ area: AREA.id, role: key, check: "sidebar links To do", expected: "shown", outcome: todo ? "fail" : "pass", detail: todo ?? undefined, attempt: testInfo.retry })
        if (todo) problems.push(todo)
      } finally {
        await context.close()
      }
      expect(problems, problems.join("\n")).toEqual([])
    })
  }

  test("an account not on the roster cannot sign in", async ({ browser }, testInfo) => {
    const origin = previewOrigin()
    const context = await browser.newContext({ baseURL: origin })
    await guardContext(context, { origin, bypass: bypassSecret(), onHeld: () => {} })
    const page = await context.newPage()
    let problem: string | null
    try {
      const result = await signIn(page, origin, credentials("unrostered"))
      problem = result.ok ? "signed in" : result.message === NOT_AUTHORIZED ? null : `showed "${redact(result.message)}"`
    } finally {
      await context.close()
    }
    recordRow({ area: AREA.id, role: "unrostered", check: "sign in", expected: "not authorized", outcome: problem ? "fail" : "pass", detail: problem ?? undefined, attempt: testInfo.retry })
    expect(problem).toBeNull()
  })

  test("the admin API answers someone signed out with 401", async ({}, testInfo) => {
    const ctx = await RoleApi.signedOut()
    const problems: string[] = []
    try {
      for (const path of ["/api/admin/crm/tasks", "/api/admin/leads", "/api/admin/brands"]) {
        const status = (await sendSafely(ctx, path, { method: "GET", failOnStatusCode: false, maxRedirects: 0 })).status()
        const problem = status === 401 ? null : `${path} answered ${status}`
        recordRow({ area: AREA.id, role: "unrostered", check: `GET ${path} signed out`, expected: "401", outcome: problem ? "fail" : "pass", detail: problem ?? undefined, attempt: testInfo.retry })
        if (problem) problems.push(problem)
      }
    } finally {
      await ctx.dispose()
    }
    expect(problems, problems.join("\n")).toEqual([])
  })
})

import { appendFileSync, mkdirSync } from "node:fs"
import { expect, test, type Page } from "@playwright/test"
import { ADMIN_AREAS, type AdminArea } from "../../../lib/admin-feature-map"
import { canOpenAdminPage } from "../../../lib/admin-roles"
import { walkthroughAccount, type WalkthroughKey } from "../../../lib/staging/walkthrough-accounts"
import { RoleApi, type ApiAnswer } from "./api"
import { guardContext, type Held } from "./browser"
import { bypassSecret, previewOrigin, redact, resultsFile, sessionFile, SIGNED_IN, stateDir } from "./env"

/**
 * One area's journey (TSK-86): every signed-in walkthrough account opens each of the area's pages and gets what
 * ADMIN_PAGE_ROLES says (the page, or a refusal), then makes the area's read-only API probes and its core actions.
 * Every check is a row in the results file, which e2e/walkthrough/summary.ts turns into the role × area table.
 *
 * Who may open a page is read from lib/admin-roles.ts, never restated here. A probe or an action states the answer it
 * expects; a disagreement is a finding for the founder, not something the walkthrough decides.
 */

export { SIGNED_IN }

export interface Row {
  area: string
  role: WalkthroughKey
  check: string
  expected: string
  outcome: "pass" | "fail" | "skip"
  detail?: string
  attempt: number
}

export function recordRow(row: Row): void {
  mkdirSync(stateDir(), { recursive: true })
  appendFileSync(resultsFile(), JSON.stringify({ ...row, detail: row.detail ? redact(row.detail) : undefined }) + "\n")
}

/** A dynamic segment's value: a seed id, or one read at run time (null skips the page). */
export type Param = string | ((api: RoleApi) => Promise<string | null>)

/** A read-only GET: 200 for the roles named, 403 for the others. */
export interface Probe {
  path: string
  allowed: readonly WalkthroughKey[]
}

/** A core action: an API call a person makes in the area. It returns null when it went as expected, or the problem. */
export interface Step {
  name: string
  roles: readonly WalkthroughKey[]
  run: (api: RoleApi) => Promise<string | null>
}

export interface Journey {
  /** Values for dynamic segments, by segment name as written ("[id]" → { id: … }), or by page for two pages that differ. */
  params?: Record<string, Param>
  probes?: Probe[]
  steps?: Step[]
}

/** The texts Next.js and this app show for a refusal that streamed after the shell (status 200 with the 403 UI). */
const REFUSAL_TEXT = /This page could not be accessed|This page is not available to your account/

export function area(id: string): AdminArea {
  const found = ADMIN_AREAS.find((a) => a.id === id)
  if (!found) throw new Error(`no area "${id}" in lib/admin-feature-map.ts`)
  return found
}

async function fillPath(pattern: string, params: Record<string, Param>, api: RoleApi): Promise<string | null> {
  let out = pattern
  for (const m of pattern.matchAll(/\[([^\]]+)\]/g)) {
    const param = params[pattern] ?? params[m[1]]
    if (param === undefined) throw new Error(`${pattern}: no value for [${m[1]}]; add it to the journey's params`)
    const value = typeof param === "string" ? param : await param(api)
    if (!value) return null
    out = out.replace(m[0], encodeURIComponent(value))
  }
  return out
}

/** Opens a page and says what went wrong, or null when it did what the page table says. */
async function visit(page: Page, path: string, opens: boolean): Promise<string | null> {
  const res = await page.goto(path, { waitUntil: "domcontentloaded", timeout: 45_000 })
  const status = res?.status() ?? 0
  const heading = page.getByRole("heading").first()
  await heading.waitFor({ state: "visible", timeout: 20_000 }).catch(() => {})
  const refused = status === 403 || (await page.getByText(REFUSAL_TEXT).count()) > 0
  const signedOut = (await page.getByRole("button", { name: "Sign in with Email" }).count()) > 0
  if (signedOut) return "showed the sign-in form: the saved session did not hold"
  if (!opens) return refused ? null : `expected a refusal, got ${status} and the page`
  if (refused) return `refused (${status}) a role the page table admits`
  if (status >= 400) return `answered ${status}`
  if (await page.getByText(/Application error: a (client|server)-side exception/).count()) return "showed the error screen"
  if (!(await heading.isVisible())) return "rendered no heading"
  return null
}

export function expectStatus(answer: ApiAnswer, want: number): string | null {
  if (answer.status === want) return null
  const error = answer.body && typeof answer.body === "object" && "error" in answer.body ? ` (${String((answer.body as { error: unknown }).error)})` : ""
  return `expected ${want}, got ${answer.status}${error}`
}

/** Registers the area's tests: one per signed-in account. */
export function walkArea(areaId: string, journey: Journey = {}): void {
  const a = area(areaId)
  test.describe(a.label, () => {
    for (const key of SIGNED_IN) {
      test(key, async ({ browser }, testInfo) => {
        const role = walkthroughAccount(key).role
        if (!role) throw new Error(`${key} has no role`)
        const origin = previewOrigin()
        const problems: string[] = []
        const note = (check: string, expected: string, problem: string | null, skip = false) => {
          recordRow({ area: a.id, role: key, check, expected, outcome: skip ? "skip" : problem ? "fail" : "pass", detail: problem ?? undefined, attempt: testInfo.retry })
          if (problem && !skip) problems.push(`${check}: ${redact(problem)}`)
        }

        const context = await browser.newContext({ storageState: sessionFile(key), baseURL: origin })
        const held: Held[] = []
        await guardContext(context, { origin, bypass: bypassSecret(), onHeld: (h) => held.push(h) })
        const page = await context.newPage()
        const pageErrors: string[] = []
        page.on("pageerror", (e) => pageErrors.push(e.message.split("\n")[0]))
        const api = await RoleApi.open(key)

        try {
          for (const pattern of a.pages) {
            const path = await fillPath(pattern, journey.params ?? {}, api)
            if (!path) {
              note(`open ${pattern}`, "-", "no record to open", true)
              continue
            }
            const opens = canOpenAdminPage(role, path)
            held.length = 0
            pageErrors.length = 0
            let problem = await visit(page, path, opens)
            const writes = held.filter((h) => h.write)
            if (writes.length) problem = [problem, `tried ${writes.map((h) => `${h.method} ${h.path} (${h.why})`).join("; ")}`].filter(Boolean).join("; ")
            if (opens && pageErrors.length) problem = [problem, `page error: ${pageErrors[0]}`].filter(Boolean).join("; ")
            const reads = held.filter((h) => !h.write)
            const heldNote = reads.length ? ` (held back: ${[...new Set(reads.map((h) => h.path))].join(", ")})` : ""
            note(`open ${path}${heldNote}`, opens ? "opens" : "refused", problem)
          }

          for (const probe of journey.probes ?? []) {
            const want = probe.allowed.includes(key) ? 200 : 403
            note(`GET ${probe.path}`, String(want), expectStatus(await api.call("GET", probe.path), want))
          }

          for (const step of journey.steps ?? []) {
            if (!step.roles.includes(key)) continue
            let problem: string | null
            try {
              problem = await step.run(api)
            } catch (err) {
              problem = err instanceof Error ? err.message.split("\n")[0] : String(err)
            }
            note(step.name, "as stated", problem)
          }
        } finally {
          await api.close()
          await context.close()
        }

        expect(problems, problems.join("\n")).toEqual([])
      })
    }
  })
}

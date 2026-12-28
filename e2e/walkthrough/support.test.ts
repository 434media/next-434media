import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { request } from "@playwright/test"
import { ask, notReached, PREVIEW_ORIGIN as REACH_ORIGIN } from "./reach.mjs"
import { safeRequestError, sendSafely } from "./support/api"
import { missingSettings, PREVIEW_ORIGIN, previewOrigin, redact } from "./support/env"
import { offOrigin } from "./support/session"
import type { Row } from "./support/walk"
import { cell, renderSummary } from "./summary"

/**
 * Offline checks of the walkthrough's own plumbing (TSK-86): it walks only a preview of this project, an error message
 * cannot carry a credential, the role × area table reads as it should, and a failed walk is red while one that never
 * reached staging is "not run" (TSK-152). No browser and no outside network (some tests ask a local server): `tsx --test e2e/walkthrough/support.test.ts`.
 */

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const before: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) {
    before[k] = process.env[k]
    if (vars[k] === undefined) delete process.env[k]
    else process.env[k] = vars[k]
  }
  try {
    fn()
  } finally {
    for (const k of Object.keys(before)) {
      if (before[k] === undefined) delete process.env[k]
      else process.env[k] = before[k]
    }
  }
}

test("the walkthrough walks only a Vercel preview of this project", () => {
  for (const ok of ["https://next-434media-glt3zhxhc-434media.vercel.app", "https://next-434media-6qvfc03i0-434media.vercel.app/"]) {
    withEnv({ WALKTHROUGH_BASE_URL: ok }, () => assert.equal(previewOrigin(), ok.replace(/\/$/, "")))
  }
  for (const bad of ["https://www.434media.com", "https://next-434media.vercel.app", "https://next-434media-434media.vercel.app", "https://next-434media-git-main-434media.vercel.app", "https://next-434media-git-claude-x-434media.vercel.app", "https://next-434media-foo-434media-434media.vercel.app", "https://next-434media-glt3zhxhc0-434media.vercel.app", "https://next-434media-GLT3ZHXHC-434media.vercel.app", "http://next-434media-glt3zhxhc-434media.vercel.app", "https://evil.example/x-434media.vercel.app", "https://other-project-abc-434media.vercel.app", "", undefined]) {
    withEnv({ WALKTHROUGH_BASE_URL: bad }, () => assert.throws(() => previewOrigin(), /must be a Vercel preview/, String(bad)))
  }
})

test("missing settings are named, never shown", () => {
  withEnv({ STAGING_WALK_SUPER_PASSWORD: undefined, STAGING_WALK_FULL_EMAIL: "someone-test-value" }, () => {
    const missing = missingSettings()
    assert.ok(missing.includes("STAGING_WALK_SUPER_PASSWORD"))
    assert.ok(!missing.includes("STAGING_WALK_FULL_EMAIL"))
    assert.ok(!missing.join(" ").includes("someone-test-value"))
  })
})

test("redact replaces every credential the run holds", () => {
  withEnv({ STAGING_WALK_CRM_PASSWORD: "pw-0123456789abcdef", VERCEL_AUTOMATION_BYPASS_SECRET: "bypass-value-123" }, () => {
    const text = redact("fill(pw-0123456789abcdef) with header bypass-value-123")
    assert.equal(text, "fill([redacted]) with header [redacted]")
  })
})

test("the summary shows a role × area table and lists findings from each test's last attempt", () => {
  const rows: Row[] = [
    { area: "todo", role: "super", check: "open /admin/todo", expected: "opens", outcome: "pass", attempt: 0 },
    { area: "todo", role: "crm", check: "open /admin/todo", expected: "opens", outcome: "fail", detail: "answered 500", attempt: 0 },
    { area: "todo", role: "crm", check: "open /admin/todo", expected: "opens", outcome: "pass", attempt: 1 },
    { area: "finance", role: "intern", check: "open /admin/finance", expected: "refused", outcome: "fail", detail: "a | pipe", attempt: 0 },
    { area: "every-page", role: "unrostered", check: "sign in", expected: "not authorized", outcome: "pass", attempt: 0 },
  ]
  const text = renderSummary(rows, "Test")
  assert.match(text, /\| To do \| ✅ 1 \| – \| ✅ 1 \| – \| – \|/)
  assert.match(text, /\| Finance \| – \| – \| – \| ❌ 1 of 1 \| – \|/)
  assert.match(text, /\| On every page \| – \| – \| – \| – \| ✅ 1 \|/)
  assert.match(text, /### Findings/)
  assert.ok(!text.includes("answered 500"), "a retried test's first attempt is not a finding")
  assert.ok(text.includes("a \\| pipe"), "a pipe in a detail cannot break the table")
  assert.match(renderSummary([]), /No results/)
  assert.match(renderSummary([]), /No page was checked\. The cause can be staging itself/)
})

test("a table cell escapes backslashes before pipes, and folds line breaks", () => {
  assert.equal(cell("a | b"), "a \\| b")
  assert.equal(cell("C:\\path\\|x"), "C:\\\\path\\\\\\|x", "a backslash cannot pair with the escape before a pipe")
  assert.equal(cell("one\r\ntwo\nthree"), "one two three")
})

test("a failed API request's error carries no cookie, header or bypass value", async () => {
  // A server that hangs up on every request: the request fails after Playwright has logged its headers.
  const server = createServer((req) => req.socket.destroy())
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const cookieValue = "walk-test-cookie-7f3a91c2"
  const bypassValue = "walk-test-bypass-0be4d5e6"
  const ctx = await request.newContext({
    baseURL: `http://127.0.0.1:${port}`,
    extraHTTPHeaders: { "x-vercel-protection-bypass": bypassValue },
    storageState: {
      cookies: [{ name: "__session", value: cookieValue, domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }],
      origins: [],
    },
  })
  try {
    const options = { method: "GET", failOnStatusCode: false, maxRedirects: 0 }
    const raw = await ctx.fetch("/api/admin/crm/tasks", options).then(() => null, (e: Error) => e)
    assert.ok(raw?.message.includes(cookieValue), "Playwright's own error lists the request's cookie: the hazard this guards")
    const safe = await sendSafely(ctx, "/api/admin/crm/tasks", options).then(() => null, (e: Error) => e)
    assert.ok(safe, "the failure is still thrown")
    for (const text of [safe.message, safe.stack ?? ""]) {
      assert.ok(!text.includes(cookieValue), "no cookie value")
      assert.ok(!text.includes(bypassValue), "no bypass value")
      assert.ok(!/cookie|x-vercel-protection-bypass|Call log|\u2192/i.test(text), `no header or call-log text: ${text}`)
    }
  } finally {
    await ctx.dispose()
    await new Promise((resolve) => server.close(resolve))
  }
})

test("an error that names a credential header has its value scrubbed", () => {
  const e = safeRequestError(new Error("failed: cookie: __session=abc123; other=def456 and authorization: Bearer-xyz\nCall log:\n  - cookie: x"))
  assert.equal(e.message, "failed: cookie: [redacted] and authorization: [redacted]")
})

test("sign-in types a credential only on the preview's own origin", () => {
  const origin = "https://next-434media-abc123xyz-434media.vercel.app"
  assert.equal(offOrigin(`${origin}/admin/todo`, origin), null)
  assert.match(offOrigin("https://accounts.example.com/signin", origin) ?? "", /was on https:\/\/accounts\.example\.com, not the preview; nothing was typed/)
  assert.match(offOrigin("about:blank", origin) ?? "", /not the preview/)
  assert.match(offOrigin(`${origin}.evil.example/admin`, origin) ?? "", /not the preview/)
})

test("not run only when staging gave no answer, was shut, or Vercel answered for it; anything else walks and can go red", () => {
  assert.match(notReached(null) ?? "", /did not answer/)
  assert.match(notReached({ status: 503, fromApp: true, vercelError: "" }) ?? "", /503/, "a preview that is not on staging")
  assert.match(notReached({ status: 503, fromApp: false, vercelError: "" }) ?? "", /503/, "a paused deployment")
  for (const status of [302, 307, 401, 403]) assert.match(notReached({ status, fromApp: false, vercelError: "" }) ?? "", /preview protection/, String(status))
  assert.match(notReached({ status: 404, fromApp: false, vercelError: "DEPLOYMENT_NOT_FOUND" }) ?? "", /not there to walk/, "a deleted preview")
  assert.equal(notReached({ status: 401, fromApp: true, vercelError: "" }), null, "the seed route refusing someone signed out: ready")
  // Each of these can be the change's own fault, so none is excused as "not run".
  for (const status of [200, 404, 500, 502, 504]) assert.equal(notReached({ status, fromApp: false, vercelError: "" }), null, String(status))
  assert.equal(notReached({ status: 500, fromApp: false, vercelError: "FUNCTION_INVOCATION_FAILED" }), null, "the app crashed")
  assert.equal(String(REACH_ORIGIN), String(PREVIEW_ORIGIN), "both files accept the same preview addresses")
})

test("the reach check tells the app's own 401 from Vercel's, follows no redirect, and reads a hang-up as no answer", async () => {
  const seen: string[] = []
  let mode: "app" | "door" | "redirect" | "hang-up" = "app"
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers["x-vercel-protection-bypass"]}`)
    if (mode === "hang-up") return void req.socket.destroy()
    if (mode === "redirect") return void res.writeHead(302, { location: "/elsewhere" }).end()
    if (mode === "door") return void res.writeHead(401, { "content-type": "text/html" }).end("<p>Authentication Required</p>")
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    assert.deepEqual(await ask(origin, "walk-test-bypass"), { status: 401, fromApp: true, vercelError: "" })
    mode = "door"
    assert.deepEqual(await ask(origin, "walk-test-bypass"), { status: 401, fromApp: false, vercelError: "" })
    mode = "redirect"
    assert.deepEqual(await ask(origin, "walk-test-bypass"), { status: 302, fromApp: false, vercelError: "" })
    mode = "hang-up"
    assert.equal(await ask(origin, "walk-test-bypass"), null)
    assert.deepEqual([...new Set(seen)], ["/api/admin/staging/seed walk-test-bypass"], "the redirect was not followed")
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("the workflow lets a failed walk fail the check, and skips the walk when staging was not reached", () => {
  const workflow = readFileSync(join(__dirname, "../../.github/workflows/staging-walkthrough.yml"), "utf8")
  assert.doesNotMatch(workflow, /continue-on-error/, "a failed walk must be red")
  const walk = workflow.slice(workflow.indexOf("\n  walk:\n"))
  assert.match(walk, /^\n  walk:\n    needs: find-staging\n    if: needs\.find-staging\.outputs\.run == 'true'\n/)
  assert.match(walk, /run: pnpm exec playwright test\n/)
  assert.match(workflow.slice(0, workflow.indexOf("\n  walk:\n")), /run: node e2e\/walkthrough\/reach\.mjs\n/)
})

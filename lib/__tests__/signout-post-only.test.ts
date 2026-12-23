/**
 * Offline. Admin sign-out is POST only (TSK-83 L2): a GET signed the person out, so any page could do it with a link or
 * an image. The route has no GET handler, so Next.js answers 405, and every caller posts. A form on another site can
 * post, so both sign-out routes refuse one.
 * Run: tsx --test lib/__tests__/signout-post-only.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { NextRequest } from "next/server"
import { stubModule } from "./helpers/stub-module"
import { SESSION_COOKIE } from "../session-cookie"

const deleted: string[] = []
const post = (path: string, headers: Record<string, string>) => new NextRequest(`https://example.com${path}`, { method: "POST", headers })
stubModule(require.resolve("next/headers"), {
  cookies: async () => ({ get: () => undefined, delete: (name: string) => void deleted.push(name) }),
  headers: async () => new Headers(),
})

test("a GET cannot sign anyone out: the route answers POST only", async () => {
  const route: Record<string, unknown> = await import("../../app/api/auth/signout/route")
  // Next.js answers 405 for a method with no handler, and serves HEAD only from GET.
  const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].filter((m) => typeof route[m] === "function")
  assert.deepEqual(methods, ["POST"])
})

test("a POST clears the session cookie", async () => {
  const { POST } = await import("../../app/api/auth/signout/route")
  deleted.length = 0
  const res = await POST(post("/api/auth/signout", { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { success: true })
  assert.deepEqual(deleted, [SESSION_COOKIE])
})

test("a form or script on another site cannot sign anyone out, in admin or travel", async () => {
  const admin = await import("../../app/api/auth/signout/route")
  const travel = await import("../../app/api/travel/auth/signout/route")
  for (const [url, POST] of [["/api/auth/signout", admin.POST], ["/api/travel/auth/signout", travel.POST]] as const) {
    for (const site of ["cross-site", "same-site"]) {
      deleted.length = 0
      const headers = { "sec-fetch-site": site, "sec-fetch-mode": "navigate", origin: "https://other.example" }
      assert.equal((await POST(post(url, headers))).status, 403, `${url} ${site}`)
      assert.deepEqual(deleted, [], `${url} ${site}`)
    }
  }
})

test("the travel form, which navigates, still signs out", async () => {
  const { POST } = await import("../../app/api/travel/auth/signout/route")
  deleted.length = 0
  const res = await POST(post("/api/travel/auth/signout", { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", origin: "null" }))
  assert.equal(res.status, 303)
  assert.equal(new URL(res.headers.get("location") ?? "").pathname, "/travel/sign-in")
  assert.equal(deleted.length, 1)
})

test("every caller posts: no link, redirect or plain fetch to the sign-out route", () => {
  const root = join(__dirname, "..", "..")
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) return n === "node_modules" || n === "__tests__" || n.startsWith(".") ? [] : sources(p)
      return /\.(ts|tsx)$/.test(n) ? [p] : []
    })
  let calls = 0
  for (const file of ["app", "components", "lib"].flatMap((d) => sources(join(root, d)))) {
    const src = readFileSync(file, "utf8")
    for (const m of src.matchAll(/["'`]\/api\/auth\/signout\b/g)) {
      calls++
      const around = src.slice(m.index - "fetch(".length, m.index + 80)
      assert.match(around, /^fetch\(["'`]\/api\/auth\/signout["'`], \{ method: "POST"/, relative(root, file))
    }
  }
  assert.ok(calls >= 3, `only ${calls} callers found`)
})

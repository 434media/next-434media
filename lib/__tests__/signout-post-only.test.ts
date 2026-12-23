/**
 * Offline. Admin sign-out is POST only (TSK-83 L2): a GET signed the person out, so any page could do it with a link or
 * an image. The route has no GET handler, so Next.js answers 405, and every caller posts.
 * Run: tsx --test lib/__tests__/signout-post-only.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { stubModule } from "./helpers/stub-module"
import { SESSION_COOKIE } from "../session-cookie"

const deleted: string[] = []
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
  const res = await POST()
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { success: true })
  assert.deepEqual(deleted, [SESSION_COOKIE])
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

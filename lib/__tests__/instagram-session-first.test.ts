/**
 * Offline. The Instagram routes check the session before anything else (TSK-83 L5): four of them reported which
 * settings were missing, by name, to anyone who asked. Signed out, every route answers 401 and says nothing more; a
 * signed-in admin still gets the setup help. The real gate and session cookie run here; the request scope and Firestore
 * are faked, and no Instagram setting is present.
 * Run: tsx --test lib/__tests__/instagram-session-first.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { stubModule } from "./helpers/stub-module"
import { SESSION_COOKIE, signPayload } from "../session-cookie"

const ADMIN = "admin@example.com"
delete process.env.VERCEL_ENV
process.env.ADMIN_SESSION_SECRET = "an-invented-secret-for-this-test-only-0123456789"
process.env.ADMIN_OWNER_EMAILS = ADMIN
for (const key of Object.keys(process.env)) if (/^(INSTAGRAM|FACEBOOK)_/.test(key)) delete process.env[key]

let cookie: string | undefined
stubModule(require.resolve("next/headers"), {
  cookies: async () => ({ get: (name: string) => (cookie && name === SESSION_COOKIE ? { value: cookie } : undefined) }),
  headers: async () => new Headers(),
})
// An owner is admitted while Firestore is unreachable (lib/auth.ts).
stubModule(require.resolve("../firebase-admin"), {
  getDb: () => {
    throw new Error("offline test")
  },
})

function signedIn(): string {
  const payload = Buffer.from(
    JSON.stringify({ user: { email: ADMIN, name: "Admin", role: "crm_super_admin" }, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
  ).toString("base64url")
  return `${payload}.${signPayload(payload)}`
}

const ROUTES = readdirSync(join(__dirname, "../../app/api/instagram")).filter((n) => !n.startsWith("."))
const BRANDS = ["ampd", "milcity", "txmx", "vemos"]

async function get(name: string) {
  const route = await import(`../../app/api/instagram/${name}/route`)
  const res: Response = await route.GET(new NextRequest(`https://www.434media.com/api/instagram/${name}?endpoint=account-info`))
  return { status: res.status, body: await res.json() }
}

test("signed out, every Instagram route answers 401 and names no setting", async () => {
  cookie = undefined
  assert.deepEqual(BRANDS.filter((b) => !ROUTES.includes(b)), [])
  for (const name of ROUTES) assert.deepEqual(await get(name), { status: 401, body: { error: "Unauthorized" } }, name)
})

test("a forged cookie is signed out too", async () => {
  cookie = `${signedIn().split(".")[0]}.not-the-signature`
  for (const name of BRANDS) assert.equal((await get(name)).status, 401, name)
})

test("a signed-in admin still gets the setup help", async () => {
  cookie = signedIn()
  for (const name of BRANDS) {
    const { status, body } = await get(name)
    assert.equal(status, 400, name)
    assert.equal(body.error, "Instagram API not configured properly.", name)
    assert.ok(body.missingVariables.length > 0, name)
  }
})

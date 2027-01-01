/**
 * Offline. The unsubscribe link asks first (TSK-83 L1; founder, 2026-12-14: "confirm page"): a GET, which a mail scanner
 * makes on every link it checks, changes nothing and shows a page with one button; only a POST unsubscribes, from that
 * button or from a mail client's one-click request (RFC 8058). An invalid link gets the same neutral answer as before,
 * and no answer says whether an address is on a list. The route's own handlers run here, with the suppression list faked.
 * Run: tsx --test lib/__tests__/unsubscribe-confirm.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { NextRequest } from "next/server"
import { stubModule } from "./helpers/stub-module"
import { signUnsubscribe, unsubscribeUrl } from "../unsubscribe-token"
import { securityHeaders } from "../security-headers"

process.env.UNSUBSCRIBE_SECRET = "test-secret-for-unsubscribe-confirm"
delete process.env.UNSUBSCRIBE_SECRET_PREVIOUS
// No key: lib/mailchimp-opt-out.ts answers "not-configured" and calls nothing.
delete process.env.MAILCHIMP_API_KEY

const suppressed: string[] = []
stubModule(require.resolve("../firestore-suppression"), {
  addSuppression: async (email: string, reason: string) => void suppressed.push(`${email} ${reason}`),
  recordMailchimpOptOut: async () => {},
})

const BASE = "https://www.434media.com"
const EMAIL = "fan+news@example.com"
const LINK = unsubscribeUrl(BASE, EMAIL)

async function call(method: "GET" | "POST", url: string, body?: string | FormData) {
  const route = await import("../../app/api/unsubscribe/route")
  suppressed.length = 0
  const headers = typeof body === "string" ? { "content-type": "application/x-www-form-urlencoded" } : undefined
  const res = await route[method](new NextRequest(url, { method, body, headers }))
  return { res, text: await res.text(), wrote: [...suppressed] }
}

/** What the page's form sends when its button is pressed: every hidden field, to the page's own address. */
function pressButton(html: string): string {
  const fields = [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]])
  assert.ok(fields.length > 0, "the form marks a press of the page's button")
  return new URLSearchParams(fields).toString()
}

test("a GET changes nothing: it shows a confirm page with one button", async () => {
  const { res, text, wrote } = await call("GET", LINK)
  assert.deepEqual(wrote, [], "a mail scanner that opens the link must not unsubscribe anyone")
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/)
  assert.match(text, /Unsubscribe from 434 MEDIA emails\?/)
  assert.equal(text.match(/<button\b/g)?.length, 1)
  assert.match(text, /<button type="submit"[^>]*>Unsubscribe<\/button>/)
})

test("the confirm page works without JavaScript, and its form posts back to the same link", async () => {
  const { text } = await call("GET", LINK)
  assert.doesNotMatch(text, /<script\b|\son\w+=|javascript:/i)
  assert.match(text, /<form method="post"/)
  // No action: the browser posts to the page's own address, token included, and the token is never written in the page.
  assert.doesNotMatch(text, /\baction=/)
  assert.ok(!text.includes(signUnsubscribe(EMAIL)))
  assert.match(text, /<meta name="viewport" content="width=device-width, initial-scale=1"/)
})

test("pressing the page's button unsubscribes, and answers with a page", async () => {
  const { text: page } = await call("GET", LINK)
  const { res, text, wrote } = await call("POST", LINK, pressButton(page))
  assert.deepEqual(wrote, [`${EMAIL} unsubscribe-link`])
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/)
  assert.match(text, /You&rsquo;re unsubscribed/)
  assert.doesNotMatch(text, /<form\b/)
})

test("a mail client's one-click request unsubscribes (RFC 8058), url-encoded or multipart, and keeps its JSON answer", async () => {
  const multipart = new FormData()
  multipart.set("List-Unsubscribe", "One-Click")
  for (const body of ["List-Unsubscribe=One-Click", multipart, undefined]) {
    const { res, text, wrote } = await call("POST", LINK, body)
    assert.deepEqual(wrote, [`${EMAIL} unsubscribe-link`])
    assert.equal(res.status, 200)
    assert.deepEqual(JSON.parse(text), { ok: true })
  }
})

test("an invalid link gets one neutral answer on every path, and changes nothing", async () => {
  const other = signUnsubscribe("someone-else@example.com")
  const bad = [`${BASE}/api/unsubscribe`, `${BASE}/api/unsubscribe?e=${encodeURIComponent(EMAIL)}`, `${BASE}/api/unsubscribe?e=${encodeURIComponent(EMAIL)}&t=${other}`]
  const { text: page } = await call("GET", LINK)
  const seen = new Set<string>()
  for (const url of bad) {
    for (const [method, body] of [["GET", undefined], ["POST", pressButton(page)]] as const) {
      const { res, text, wrote } = await call(method, url, body)
      assert.deepEqual(wrote, [])
      assert.equal(res.status, 400)
      assert.match(text, /Link not valid/)
      assert.match(text, /This unsubscribe link is invalid or has expired\./)
      assert.ok(!text.includes("@") && !text.includes("fan"), "never names an address")
      assert.doesNotMatch(text, /<form\b/)
      seen.add(text)
    }
    const oneClick = await call("POST", url, "List-Unsubscribe=One-Click")
    assert.deepEqual(oneClick.wrote, [])
    assert.equal(oneClick.res.status, 400)
    assert.deepEqual(JSON.parse(oneClick.text), { ok: false })
  }
  assert.equal(seen.size, 1, "the same page for every invalid link")
})

test("the address is escaped before it is shown", async () => {
  const { text } = await call("GET", unsubscribeUrl(BASE, `"<img src=x>"@example.com`))
  assert.ok(!text.includes("<img"))
  assert.match(text, /&quot;&lt;img src=x&gt;&quot;@example\.com/)
})

test("no answer is indexed or cached, and none loosens the site's framing rule", async () => {
  const { text: page } = await call("GET", LINK)
  for (const { res, text } of [await call("GET", LINK), await call("POST", LINK, pressButton(page)), await call("GET", `${BASE}/api/unsubscribe`)]) {
    assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow")
    assert.match(text, /<meta name="robots" content="noindex, nofollow"/)
    assert.equal(res.headers.get("cache-control"), "no-store")
    // next.config.ts sets these on every path; the route must not set its own.
    assert.equal(res.headers.get("x-frame-options"), null)
    assert.equal(res.headers.get("content-security-policy"), null)
  }
  const site = new Map(securityHeaders.map((h) => [h.key, h.value]))
  assert.equal(site.get("X-Frame-Options"), "SAMEORIGIN")
  assert.match(site.get("Content-Security-Policy") ?? "", /frame-ancestors 'self'/)
  assert.match(readFileSync(join(__dirname, "../../next.config.ts"), "utf8"), /source: '\/:path\*', headers: securityHeaders/)
})

test("every sender that offers List-Unsubscribe offers one-click, on the signed link", () => {
  const root = join(__dirname, "..", "..")
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) return n === "node_modules" || n === "__tests__" || n.startsWith(".") ? [] : sources(p)
      return /\.(ts|tsx)$/.test(n) ? [p] : []
    })
  const senders = ["app", "lib", "scripts"].flatMap((d) => sources(join(root, d))).filter((f) => /"List-Unsubscribe":/.test(readFileSync(f, "utf8")))
  assert.deepEqual(senders.map((f) => relative(root, f)).sort(), ["lib/broadcast-send.ts", "lib/outreach-footer.ts", "lib/welcome-email.ts", "scripts/send-broadcast-test.ts"])
  for (const f of senders) {
    const src = readFileSync(f, "utf8")
    assert.match(src, /"List-Unsubscribe-Post": "List-Unsubscribe=One-Click"/, f)
    assert.match(src, /\bunsubscribeUrl\(/, f)
  }
})

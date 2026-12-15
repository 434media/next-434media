/**
 * Offline. The sign-up welcome (SP-7): every brand's message carries a working unsubscribe link and the postal address,
 * escapes what it interpolates, and the routes that send it check the address's shape on the server. Invented addresses
 * on example.com; no Firestore, no network.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { WELCOME_BRANDS, POSTAL_ADDRESS, buildWelcomeEmail, isWelcomeBrand } from "../email-templates/welcome"
import { isEmailShape } from "../email-shape"

const UNSUB = "https://www.434media.com/api/unsubscribe?e=fan%40example.com&t=0123456789abcdef0123456789abcdef"

test("every brand's welcome has the unsubscribe link and postal address in both parts", () => {
  for (const brand of WELCOME_BRANDS) {
    const { subject, html, text } = buildWelcomeEmail(brand, UNSUB)
    assert.ok(subject.length > 0, brand)
    assert.ok(text.includes(`Unsubscribe: ${UNSUB}`), `${brand} text unsubscribe`)
    assert.ok(text.includes(POSTAL_ADDRESS), `${brand} text address`)
    assert.ok(html.includes(UNSUB.replace(/&/g, "&amp;")), `${brand} html unsubscribe`)
    assert.ok(html.includes(">Unsubscribe</a>"), `${brand} html link text`)
    assert.ok(html.includes("8533 Fairhaven St., Ste 2D"), `${brand} html address`)
  }
})

test("brand names are the master's spellings and are escaped in the HTML", () => {
  assert.ok(buildWelcomeEmail("txmx", UNSUB).subject.includes("TXMX Boxing"))
  assert.ok(buildWelcomeEmail("ampd", UNSUB).subject.includes("AMPD Project"))
  assert.ok(buildWelcomeEmail("salutetotroops", UNSUB).subject.includes("Salute to Troops"))
  assert.ok(buildWelcomeEmail("sdoh", UNSUB).subject.includes("¿Qué es SDOH?"))
  const hostile = 'https://x.example.com/u?a="><script>'
  const { html } = buildWelcomeEmail("434media", hostile)
  assert.ok(!html.includes("<script>"))
})

/** The site named in the footer's "you signed up at <url>." sentence, parsed rather than substring-matched. */
function signupUrl(text: string): URL {
  const match = /signed up at (\S+?)\.(?:\s|$)/.exec(text)
  assert.ok(match, "footer names the sign-up site")
  return new URL(match[1])
}

test("the sign-up site can be named when the form is not on the brand's own site", () => {
  const shop = signupUrl(buildWelcomeEmail("txmx", UNSUB, "https://www.434media.com/shop").text)
  assert.equal(shop.hostname, "www.434media.com")
  assert.equal(shop.pathname, "/shop")
  assert.equal(signupUrl(buildWelcomeEmail("txmx", UNSUB).text).hostname, "www.txmxboxing.com")
})

test("a fan account's welcome is worded as an account and promises no updates", () => {
  const { subject, text } = buildWelcomeEmail("txmxfan", UNSUB)
  assert.ok(subject.includes("fan account"))
  assert.ok(!text.includes("updates at this address"))
})

test("only known brands pass", () => {
  assert.equal(isWelcomeBrand("ampd"), true)
  assert.equal(isWelcomeBrand("digitalcanvas"), false)
  assert.equal(isWelcomeBrand(undefined), false)
})

test("the server-side shape check refuses what an '@' check let through", () => {
  for (const bad of ["@", "a@", "@example.com", "a@example", "a b@example.com", "a@@example.com", "a@.com", "a@example.", `${"a".repeat(250)}@example.com`]) {
    assert.equal(isEmailShape(bad), false, bad)
  }
  assert.equal(isEmailShape("fan@example.com"), true)
})

test("every sign-up route checks the shape on the server and leaves the welcome for the confirmation, after the response", () => {
  const root = join(__dirname, "..", "..")
  for (const route of ["newsletter", "sdoh-newsletter", "sdoh-impact-report", "txmx-newsletter", "thefeed-newsletter"]) {
    const src = readFileSync(join(root, "app", "api", route, "route.ts"), "utf8")
    assert.ok(src.includes("isEmailShape(email.trim())"), `${route} shape check`)
    assert.ok(!src.includes('email.includes("@")'), `${route} still has the "@"-only check`)
    // Review 2026-12-09, M2: members start pending, so the route leaves a pending-welcome row and never sends.
    assert.ok(/after\(\(\) => queueWelcomeOnConfirm\(/.test(src), `${route} pending welcome after the response`)
    assert.ok(!src.includes("sendWelcomeEmail"), `${route} still sends the welcome at sign-up`)
    assert.ok(src.includes("requireHumanRequest()"), `${route} BotID`)
  }
  const remote = readFileSync(join(root, "app", "api", "public", "welcome", "route.ts"), "utf8")
  assert.ok(remote.includes('requireSecret(request, "WELCOME_EMAIL_API_KEY"'), "remote welcome is key-gated")
})

test("the welcome is off unless WELCOME_EMAIL_ENABLED is exactly \"true\"", async () => {
  const { welcomeEmailEnabled, sendWelcomeEmail } = await import("../welcome-email")
  assert.equal(welcomeEmailEnabled({}), false)
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: "" }), false)
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: "TRUE" }), false)
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: "1" }), false)
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: "true" }), true)

  // Off: returns before any suppression read, ledger read or send, so this runs with no Firestore and no Resend.
  const saved = process.env.WELCOME_EMAIL_ENABLED
  delete process.env.WELCOME_EMAIL_ENABLED
  try {
    assert.equal(await sendWelcomeEmail({ email: "fan@example.com", brand: "txmx" }), "disabled")
  } finally {
    if (saved !== undefined) process.env.WELCOME_EMAIL_ENABLED = saved
  }
})

test("/api/public/welcome answers 200, not 5xx, when the welcome is off", () => {
  const src = readFileSync(join(process.cwd(), "app/api/public/welcome/route.ts"), "utf8")
  assert.ok(/if \(outcome === "failed"\) return/.test(src), "only a failed send is a 502")
  assert.ok(!/"disabled"/.test(src), "disabled is not singled out for an error")
})

/**
 * Offline. Only the founder is sent what a deal is worth (TSK-179; founder, 2026-12-27: "hide first"; lib/deal-amounts.ts).
 *
 * Every route that answers with a deal, or with a figure made from deals, is called here as the founder, a super admin who
 * is not the founder, a full admin, crm_only, an intern, and someone signed in under the founder's address without a
 * verified email. The raw answer is searched for the amounts' names and for the figures themselves. The routes, the
 * CRM reads, the 30-second list cache and the guard are the real ones, over an in-memory Firestore; only the session and
 * the outside services are replaced. Then: a save by someone who cannot see the amounts keeps them, the shared cache is
 * not changed, and the stored digest, the emails, Ask and the pages carry none. Every name, address and figure is invented.
 */
import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { NextRequest } from "next/server"
import type { User } from "../session-cookie"
import { installMemoryFirestore, type MemoryFirestore } from "./helpers/memory-firestore"

process.env.ADMIN_FOUNDER_EMAIL = "founder@example.test"
process.env.CRON_SECRET = "test-only"
process.env.STALE_OPP_ALERT_RECIPIENT = "team@example.test"

const load = createRequire(__filename)
const world = installMemoryFirestore(load)
function mockModule(path: string, exports: unknown) {
  const filename = load.resolve(path)
  load.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule
}

// ── Who is asking ─────────────────────────────────────────────────────────────────────────────────────────────────

const person = (name: string, role: User["role"], emailVerified = true): User => ({ email: `${name}@example.test`, name: `Invented ${name}`, role, emailVerified })
const FOUNDER = person("founder", "crm_super_admin")
const CRM_ONLY = person("crm", "crm_only")
/** Everyone who must see no amount. The first is the reason the rule is an identity and not a role. */
const OTHERS: Record<string, User> = {
  "a super admin who is not the founder": person("super", "crm_super_admin"),
  "a full admin": person("full", "full_admin"),
  crm_only: CRM_ONLY,
  "an intern": person("intern", "intern"),
  "the founder's address, unverified": person("founder", "crm_super_admin", false),
}

let viewer: User | null = null
const signedIn = async () => (viewer ? { session: viewer } : { error: "Unauthorized", status: 401 })
mockModule("../auth", {
  getSession: async () => viewer,
  isAuthorizedAdmin: () => true,
  hasFullAdmin: async (s: User) => s.role === "full_admin" || s.role === "crm_super_admin",
  canAccessSection: () => true,
  requireAdmin: signedIn,
  requireFullAdmin: signedIn,
})
mockModule("../founder-rows-server", { taskViewerOf: async () => ({ founder: false, name: viewer?.name, keys: { assignees: ["founder@example.test"] } }) })

// ── The invented deals ────────────────────────────────────────────────────────────────────────────────────────────

// canon: invented figure, on every line of this table
const OPEN = { pitch: 48123, retainer: 24171, lifetime: 96311 } // canon: invented figure
const WON = { pitch: 71904, retainer: 13117, lifetime: 88207 } // canon: invented figure
const OLDER = { pitch: 35507, retainer: 17093, lifetime: 64019 } // canon: invented figure
const OPEN_TOTAL = OPEN.pitch + OLDER.pitch
const FIGURES = [...Object.values(OPEN), ...Object.values(WON), ...Object.values(OLDER), OPEN_TOTAL, OPEN_TOTAL + WON.pitch, OPEN.pitch + WON.pitch]

const daysFromNow = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
const AT = daysFromNow(-3)
const DEALS: Record<string, Record<string, unknown>> = {
  "client-1": { name: "Dana Example", company_name: "Example Works", email: "dana@example.test", status: "active", is_opportunity: false, source: "instagram" },
  "deal-open": {
    name: "Dana Example", company_name: "Example Works", title: "Spring film", email: "dana@example.test", status: "prospect", brand: "434 Media", is_opportunity: true, ref: "OPP-1001",
    client_id: "client-1", disposition: "proposal", assigned_to: "Invented crm", next_followup_date: daysFromNow(-10).slice(0, 10), source: "instagram",
    pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime,
  },
  "deal-won": {
    name: "Dana Example", company_name: "Example Works", title: "Autumn film", email: "dana@example.test", status: "prospect", brand: "434 Media", is_opportunity: true, ref: "OPP-1002",
    client_id: "client-1", disposition: "closed_won", assigned_to: "Invented full",
    pitch_value: WON.pitch, monthly_retainer: WON.retainer, lifetime_value: WON.lifetime,
  },
  // Stored under the names an old import used, which normalizeClientData still reads.
  "deal-older": {
    name: "Lee Example", company_name: "Sample Museum", title: "Museum film", email: "lee@example.test", status: "prospect", brand: "434 Media", is_opportunity: true, ref: "OPP-1003",
    disposition: "discovery", assigned_to: "Invented crm",
    deal_value: OLDER.pitch, "Monthly Retainer": OLDER.retainer, ltv: OLDER.lifetime,
  },
}

let db: MemoryFirestore
const stored = (id: string) => db.all("crm_clients").get(id) as Record<string, unknown>
const crm = () => load("../firestore-crm") as typeof import("../firestore-crm")
beforeEach(() => {
  db = world.reset()
  for (const [id, deal] of Object.entries(DEALS)) db.docs.set(`crm_clients/${id}`, { ...deal, created_at: AT, updated_at: AT })
  crm().invalidateCache()
  viewer = null
  wonEvents.length = 0
  sent.length = 0
})

// ── Outside services, replaced ────────────────────────────────────────────────────────────────────────────────────

const wonEvents: { value: number }[] = []
const sent: Record<string, unknown>[] = []
mockModule("../ga4-events", { trackOpportunityWon: async (e: { value: number }) => void wonEvents.push(e), trackLeadConverted: async () => {} })
mockModule("../resend", { getResend: () => ({ emails: { send: async (m: Record<string, unknown>) => (sent.push(m), { data: { id: "email-1" }, error: null }) } }), DEFAULT_FROM: "434 <x@example.test>", assertVerifiedSender: () => {} })
mockModule("../search-console", {})
mockModule("../crux", {})
mockModule("../analytics-config", { validateAnalyticsConfig: () => true, getConfigurationStatus: () => ({ configured: true, missingVariables: [], hasServiceAccountKey: true, configuredProperties: ["1"] }) })
mockModule("../google-analytics", {
  getAvailableProperties: () => [{ id: "1", name: "Example" }],
  getTopEvents: async () => ({ propertyId: "1", totalEvents: 5, data: [{ eventName: "sign_up", eventCount: 4, eventValue: 7 }, { eventName: "opportunity_won", eventCount: 1, eventValue: WON.pitch }] }),
  getConversionsData: async () => ({ propertyId: "1", totalConversions: 5, totalRevenue: WON.pitch, data: [{ eventName: "sign_up", conversions: 4, totalRevenue: 0 }, { eventName: "opportunity_won", conversions: 1, totalRevenue: WON.pitch }] }),
})

// ── Searching an answer ───────────────────────────────────────────────────────────────────────────────────────────

const NAMES = ["pitch_value", "monthly_retainer", "lifetime_value", "deal_value", "retainer", "Monthly Retainer", "ltv", "Lifetime Value", "value", "totalValue", "pipelineValue", "closedWonValue", "wonValue"]
/** Every amount in a raw answer: a field by its name, or a figure, grouped or not, whatever it is called. */
function amountsIn(raw: string): string[] {
  const names = NAMES.filter((n) => raw.includes(`"${n}":`))
  const figures = FIGURES.flatMap((n) => [String(n), n.toLocaleString("en-US")]).filter((n) => new RegExp(`(?<![\\d,.])${n}(?!\\d)`).test(raw))
  return [...names, ...new Set(figures)]
}

type Handler = (r: NextRequest, ctx?: unknown) => Promise<Response>
const handler = (path: string, method: string) => (load(`../../app/api/${path}/route`) as Record<string, Handler>)[method]
const request = (path: string, init?: { method: string; body: unknown }) =>
  new NextRequest(`https://example.test/api/${path}`, init ? { method: init.method, body: JSON.stringify(init.body) } : undefined)
async function get(route: string, query = "", params?: Record<string, string>): Promise<{ status: number; raw: string }> {
  const res = await handler(route, "GET")(request(route + query), { params: Promise.resolve(params ?? {}) })
  return { status: res.status, raw: await res.text() }
}
async function write(method: "PUT" | "POST", body: Record<string, unknown>): Promise<{ status: number; raw: string }> {
  const res = await handler("admin/crm/clients", method)(request("admin/crm/clients", { method, body }))
  return { status: res.status, raw: await res.text() }
}
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { log, error, warn } = console
  Object.assign(console, { log: () => {}, error: () => {}, warn: () => {} })
  try {
    return await run()
  } finally {
    Object.assign(console, { log, error, warn })
  }
}

// ── Every route, as every role ────────────────────────────────────────────────────────────────────────────────────

/** `has`: text every role's answer holds, so "no amounts" is never an empty answer. `founder`: figures only his holds. */
interface Case { name: string; call: () => Promise<{ status: number; raw: string }>; has: string[]; founder: number[] }
const range = `?startDate=${daysFromNow(-30).slice(0, 10)}&endDate=${daysFromNow(1).slice(0, 10)}`
const CASES: Case[] = [
  { name: "clients: the list", call: () => get("admin/crm/clients"), has: ["Spring film", "Autumn film", "Museum film"], founder: [...Object.values(OPEN), ...Object.values(WON), ...Object.values(OLDER)] },
  { name: "clients: the list, past the cache", call: () => get("admin/crm/clients", "?fresh=1"), has: ["Spring film"], founder: Object.values(OPEN) },
  { name: "clients: one by id", call: () => get("admin/crm/clients", "?id=deal-open"), has: ["Spring film"], founder: Object.values(OPEN) },
  { name: "clients: one with the older field names", call: () => get("admin/crm/clients", "?id=deal-older"), has: ["Museum film"], founder: Object.values(OLDER) },
  { name: "clients: by status", call: () => get("admin/crm/clients", "?status=prospect"), has: ["Spring film", "Museum film"], founder: [...Object.values(OPEN), ...Object.values(OLDER)] },
  { name: "opportunities: the list", call: () => get("admin/crm/opportunities"), has: ["Spring film", "Autumn film"], founder: [OPEN.pitch, WON.pitch, OLDER.pitch] },
  { name: "opportunities: one by id", call: () => get("admin/crm/opportunities", "?id=deal-open"), has: ["Spring film"], founder: [OPEN.pitch] },
  { name: "opportunities: by stage", call: () => get("admin/crm/opportunities", "?stage=closed_won"), has: ["Autumn film"], founder: [WON.pitch] },
  { name: "opportunities: by client", call: () => get("admin/crm/opportunities", "?client_id=client-1"), has: ["Spring film"], founder: [OPEN.pitch, WON.pitch] },
  { name: "opportunities: the pipeline", call: () => get("admin/crm/opportunities", "?view=pipeline"), has: ["Spring film", "Closed Won"], founder: [OPEN.pitch, WON.pitch] },
  { name: "the dashboard: totals, pipeline, recent activity", call: () => get("admin/crm"), has: ["Spring film", "recentActivity", "stats"], founder: [OPEN_TOTAL, WON.pitch, ...Object.values(OPEN)] },
  { name: "the client 360", call: () => get("admin/crm/clients/[id]/360", "", { id: "client-1" }), has: ["Spring film", "opportunitiesWon", "Opportunity created"], founder: [OPEN.pitch, WON.pitch] },
  { name: "analytics: events", call: () => get("analytics", "?endpoint=events"), has: ["sign_up", "opportunity_won", '"eventValue":7'], founder: [WON.pitch] },
  { name: "analytics: conversions", call: () => get("analytics", "?endpoint=conversions"), has: ["sign_up", "opportunity_won"], founder: [WON.pitch] },
  // These read whole deals and answer without their amounts, for the founder too.
  { name: "the funnel KPIs", call: () => get("admin/kpis/funnel"), has: ["kpis"], founder: [] },
  { name: "the follow-up queue", call: () => get("admin/followups"), has: ["Spring film"], founder: [] },
  { name: "leads from Instagram", call: () => get("admin/instagram/attributed-leads", range), has: ["Dana Example"], founder: [] },
]

for (const c of CASES) {
  test(`${c.name}: the founder's amounts are his alone`, () => quietly(async () => {
    for (const [who, session] of Object.entries(OTHERS)) {
      viewer = session
      const { status, raw } = await c.call()
      assert.equal(status, 200, `${who}: ${raw.slice(0, 200)}`)
      for (const text of c.has) assert.ok(raw.includes(text), `${who} still gets ${text}`)
      assert.deepEqual(amountsIn(raw), [], who)
    }
    // Straight after them, so from the list cache they read: his answer is whole.
    viewer = FOUNDER
    const { status, raw } = await c.call()
    assert.equal(status, 200)
    for (const figure of c.founder) assert.ok(amountsIn(raw).includes(String(figure)) || amountsIn(raw).includes(figure.toLocaleString("en-US")), `the founder gets ${figure}`)
    viewer = null
    assert.ok([401, 403].includes((await c.call()).status), "nobody signed in")
  }))
}

test("the page is told whether the amounts are there, so a hidden one is never drawn as zero", () => quietly(async () => {
  viewer = FOUNDER
  assert.equal(JSON.parse((await get("admin/crm/clients")).raw).amounts_visible, true)
  viewer = CRM_ONLY
  for (const q of ["", "?id=deal-open", "?status=prospect"]) assert.equal(JSON.parse((await get("admin/crm/clients", q)).raw).amounts_visible, false, q)
}))

test("with no founder configured, no one is sent an amount", () => quietly(async () => {
  const configured = process.env.ADMIN_FOUNDER_EMAIL
  try {
    for (const value of [undefined, "", "not-an-address"]) {
      if (value === undefined) delete process.env.ADMIN_FOUNDER_EMAIL
      else process.env.ADMIN_FOUNDER_EMAIL = value
      viewer = FOUNDER
      for (const c of CASES) assert.deepEqual(amountsIn((await c.call()).raw), [], `${c.name}, setting ${value}`)
    }
  } finally {
    process.env.ADMIN_FOUNDER_EMAIL = configured
  }
}))

test("converting a lead answers with the client and without its amounts", () => quietly(async () => {
  const client = { id: "deal-new", name: "Dana Example", is_opportunity: true, pitch_value: OPEN.pitch, retainer: OPEN.retainer }
  const convert = load.resolve("../../app/api/admin/leads/[id]/convert/route")
  const crmPath = load.resolve("../firestore-crm"), leadsPath = load.resolve("../firestore-leads")
  const real = { crm: load.cache[crmPath], leads: load.cache[leadsPath] }
  try {
    mockModule("../firestore-crm", { convertLeadToClient: async () => ({ outcome: { status: "converted", clientId: client.id }, client }) })
    mockModule("../firestore-leads", { getLeadById: async () => ({ id: "lead-1", name: "Dana Example", email: "dana@example.test", status: "engaged" }), appendLeadActivity: async () => {} })
    delete load.cache[convert]
    const { POST } = load(convert) as { POST: Handler }
    const call = async () => (await POST(request("admin/leads/lead-1/convert", { method: "POST", body: {} }), { params: Promise.resolve({ id: "lead-1" }) })).text()
    for (const [who, session] of Object.entries(OTHERS)) {
      viewer = session
      const raw = await call()
      assert.ok(raw.includes("deal-new"), who)
      assert.deepEqual(amountsIn(raw), [], who)
    }
    viewer = FOUNDER
    assert.ok(amountsIn(await call()).includes("pitch_value"))
  } finally {
    load.cache[crmPath] = real.crm
    load.cache[leadsPath] = real.leads
    delete load.cache[convert]
  }
}))

// ── Writes ────────────────────────────────────────────────────────────────────────────────────────────────────────

const AMOUNTS_STORED = ["pitch_value", "monthly_retainer", "lifetime_value", "deal_value", "retainer", "Monthly Retainer", "ltv", "Lifetime Value"]
const amountsOf = (id: string) => Object.fromEntries(Object.entries(stored(id)).filter(([k]) => AMOUNTS_STORED.some((n) => k === n || k.startsWith(`${n}.`))))

test("a save by anyone else goes through and keeps the stored amounts, whatever the form sends for them", () => quietly(async () => {
  const forms: Record<string, Record<string, unknown>> = {
    "no amounts": {},
    zeros: { pitch_value: 0, monthly_retainer: 0, lifetime_value: 0 },
    "an old value": { pitch_value: 1, monthly_retainer: 2, lifetime_value: 3 },
    "cleared fields": { pitch_value: null, monthly_retainer: "", lifetime_value: null },
    "the older names": { deal_value: 1, retainer: 1, "Monthly Retainer": 1, ltv: 1, "Lifetime Value": 1 },
    "a path into a field": { "pitch_value.x": 1 },
  }
  for (const [who, session] of Object.entries(OTHERS)) {
    for (const id of ["deal-open", "deal-older"]) {
      for (const [form, amounts] of Object.entries(forms)) {
        viewer = session
        // As the page does: read the list, then save the whole form.
        await get("admin/crm/clients")
        const before = amountsOf(id)
        const title = `${form} by ${who}`
        const { status, raw } = await write("PUT", { id, title, disposition: "proposal", ...amounts })
        assert.equal(status, 200, title)
        assert.equal(stored(id).title, title, "the rest of the deal is saved")
        assert.deepEqual(amountsOf(id), before, title)
        assert.deepEqual(amountsIn(raw), [], title)
      }
    }
  }
  assert.deepEqual(amountsOf("deal-open"), { pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime })
  viewer = FOUNDER
  for (const figure of Object.values(OPEN)) assert.ok(amountsIn((await get("admin/crm/clients", "?id=deal-open")).raw).includes(String(figure)))
}))

test("the founder changes an amount, and his answer carries it", () => quietly(async () => {
  viewer = FOUNDER
  const { status, raw } = await write("PUT", { id: "deal-open", pitch_value: WON.pitch })
  assert.equal(status, 200)
  assert.equal(stored("deal-open").pitch_value, WON.pitch)
  assert.equal(stored("deal-open").monthly_retainer, OPEN.retainer)
  assert.ok(amountsIn(raw).includes(String(WON.pitch)))
}))

test("whoever creates a deal may type its amounts: stored, and left out of their answer", () => quietly(async () => {
  for (const [who, session] of Object.entries(OTHERS)) {
    viewer = session
    const { status, raw } = await write("POST", { name: "Dana Example", title: `New by ${who}`, is_opportunity: true, disposition: "discovery", pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime })
    assert.equal(status, 201, who)
    assert.deepEqual(amountsIn(raw), [], who)
    const id = (JSON.parse(raw) as { client: { id: string } }).client.id
    assert.deepEqual(amountsOf(id), { pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime }, who)
  }
  viewer = FOUNDER
  assert.ok(amountsIn((await write("POST", { name: "Dana Example", pitch_value: OPEN.pitch })).raw).includes(String(OPEN.pitch)))
}))

test("a win recorded by staff still reports its stored amount to analytics, on the server only", () => quietly(async () => {
  viewer = CRM_ONLY
  const { raw } = await write("PUT", { id: "deal-open", disposition: "closed_won", pitch_value: 0 })
  assert.deepEqual(amountsIn(raw), [])
  assert.deepEqual(wonEvents.map((e) => e.value), [OPEN.pitch])
}))

// ── The shared cache ──────────────────────────────────────────────────────────────────────────────────────────────

test("answering staff changes neither the cached records nor what the founder reads next", () => quietly(async () => {
  const { getClients } = crm()
  const before = structuredClone(await getClients())
  for (const session of Object.values(OTHERS)) {
    viewer = session
    for (const c of CASES) await c.call()
  }
  const cached = await getClients()
  assert.deepEqual(cached, before)
  assert.ok(cached.find((d) => d.id === "deal-open")?.pitch_value === OPEN.pitch)
  viewer = FOUNDER
  assert.ok(amountsIn((await get("admin/crm/clients")).raw).includes(String(OPEN.pitch)))
}))

test("the helper answers with copies: a frozen record is left as it was", () => {
  const { dealForViewer, dealsForViewer, pipelineForViewer, totalsForViewer, dealUpdatesFrom, analyticsEventsForViewer } = load("../deal-amounts") as typeof import("../deal-amounts")
  const deal = Object.freeze({ id: "d", title: "Spring film", value: OPEN.pitch, pitch_value: OPEN.pitch })
  const column = Object.freeze({ stage: "proposal", totalValue: OPEN.pitch, opportunities: Object.freeze([deal]) as unknown as (typeof deal)[] })
  for (const session of [...Object.values(OTHERS), null]) {
    assert.deepEqual(dealForViewer(deal, session), { id: "d", title: "Spring film" })
    assert.deepEqual(dealsForViewer([deal], session), [{ id: "d", title: "Spring film" }])
    assert.deepEqual(pipelineForViewer([column], session), [{ stage: "proposal", opportunities: [{ id: "d", title: "Spring film" }] }])
    assert.deepEqual(totalsForViewer({ pipelineValue: 1, open: 2 }, session), { open: 2 })
    assert.deepEqual(dealUpdatesFrom({ title: "x", pitch_value: 0 }, session, deal), { title: "x" })
  }
  assert.equal(deal.pitch_value, OPEN.pitch)
  assert.deepEqual(dealForViewer(deal, FOUNDER), deal)
  assert.notEqual(dealForViewer(deal, FOUNDER), deal)
  assert.deepEqual(dealUpdatesFrom({ pitch_value: 0 }, FOUNDER, deal), { pitch_value: 0 })
  // An events answer without the won event keeps its totals: they are not made from deals.
  const plain = { data: [{ eventName: "sign_up", eventValue: 3 }], totalRevenue: 3 }
  assert.deepEqual(analyticsEventsForViewer(plain, CRM_ONLY), plain)
})

// ── Stored and emailed copies ─────────────────────────────────────────────────────────────────────────────────────

test("the weekly digest, the stale-deal email and the follow-up email carry no amount, nor do their run records", () => quietly(async () => {
  db.docs.set("team_members/m1", { name: "Invented crm", email: "crm@example.test", isActive: true })
  for (const job of ["weekly-digest", "stale-opportunity-alert", "lead-followup-digest"]) {
    const res = await handler(`cron/${job}`, "GET")(new NextRequest(`https://example.test/api/cron/${job}`, { headers: { authorization: "Bearer test-only" } }))
    const raw = await res.text()
    assert.equal(res.status, 200, `${job}: ${raw}`)
    assert.deepEqual(amountsIn(raw), [], job)
  }
  const digests = JSON.stringify([...db.all("weekly_digests").values()])
  assert.ok(digests.includes("wonDealsThisWeek"))
  assert.deepEqual(amountsIn(digests), [])
  assert.equal(db.all("cron_runs").size, 3)
  assert.deepEqual(amountsIn(JSON.stringify([...db.all("cron_runs").values()])), [])
  assert.ok(sent.length >= 2, "both emails were written")
  for (const mail of sent) {
    assert.ok(JSON.stringify(mail).includes("Spring film"))
    assert.deepEqual(amountsIn(JSON.stringify(mail)), [])
    assert.doesNotMatch(`${mail.subject} ${mail.html} ${mail.text}`, /\$/)
  }
}))

// ── Ask and the connector ─────────────────────────────────────────────────────────────────────────────────────────

test("Ask and the 434 connector find a deal without its amounts, and moving its stage keeps them", () => quietly(async () => {
  // The connector's find is the same reader (lib/connector-434/tools.ts; lib/ask/server.ts liveAskData).
  const { liveAskData, liveApply } = load("../ask/server") as typeof import("../ask/server")
  for (const [who, session] of Object.entries({ ...OTHERS, founder: FOUNDER })) {
    const data = liveAskData(session, { founder: who === "founder" } as never)
    const found = JSON.stringify([await data.find("film", ["opportunities"]), await data.find("OPP-1001", ["opportunities"]), await data.stageTarget("opportunity", "deal-open")])
    assert.ok(found.includes("Spring film"), who)
    assert.deepEqual(amountsIn(found), [], who)
  }
  const before = amountsOf("deal-open")
  await liveApply(CRM_ONLY, { founder: false } as never)("opportunity", "deal-open", "discovery")
  assert.equal(stored("deal-open").disposition, "discovery")
  assert.deepEqual(amountsOf("deal-open"), before)
}))

// ── A new reader cannot be forgotten ──────────────────────────────────────────────────────────────────────────────

/**
 * Files that read whole deals and do not call lib/deal-amounts.ts, and why their answer holds no amount. A new route,
 * connector tool or Ask tool that reads deals fails this test until it calls the helper or is explained here.
 */
const NO_AMOUNT_IN_ANSWER: Record<string, string> = {
  "app/api/admin/followups/route.ts": "answers with names, dates and links",
  "app/api/admin/instagram/attributed-leads/route.ts": "answers with names, addresses and sources",
  "app/api/admin/kpis/funnel/route.ts": "answers with counts, rates and days",
  "app/api/cron/lead-followup-digest/route.ts": "emails names, dates and days overdue",
  "app/api/cron/stale-opportunity-alert/route.ts": "emails names, dates and days overdue",
  "app/api/cron/weekly-digest/route.ts": "stores counts",
  "lib/ask/server.ts": "answers with references, names and stages; the stage edit writes the stage alone",
  "lib/connector-434/contacts-server.ts": "counts a contact's open deals",
}

test("every route, connector tool and Ask tool that reads deals applies the rule, or is listed with its reason", () => {
  const root = join(__dirname, "..", "..")
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) return n === "__tests__" ? [] : walk(p)
      return /\.tsx?$/.test(n) ? [p] : []
    })
  const READS = /\b(getClients|getClientById|getClientsByStatus|getOpportunities|getOpportunityById|getOpportunitiesByStage|getOpportunitiesByClient|getOpportunityByRef|getPipelineView|getCustomer360|createClient|updateClient|convertLeadToClient)\s*\(/
  const HELPER = /\b(dealForViewer|dealsForViewer|pipelineForViewer|totalsForViewer)\s*\(/
  const readers = ["app/api", "lib/connector-434", "lib/ask"].flatMap((d) => walk(join(root, d)))
    .map((p) => ({ path: relative(root, p).split(sep).join("/"), src: readFileSync(p, "utf8") }))
    .filter((f) => /firestore-crm|customer-360/.test(f.src) && READS.test(f.src))
  const unfiltered = readers.filter((f) => !HELPER.test(f.src) && !(f.path === "app/api/admin/crm/clients/[id]/360/route.ts" && f.src.includes("getCustomer360(id, session)"))).map((f) => f.path)
  assert.deepEqual(unfiltered.sort(), Object.keys(NO_AMOUNT_IN_ANSWER).sort())
  assert.ok(readers.length > unfiltered.length)
})

// ── The pages ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("where an amount is hidden the board, archive, clients and dashboard draw nothing in its place", () => {
  mockModule("next/navigation", { useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/admin/opportunities" })
  const { OpportunitiesKanbanView } = load("../../components/crm/OpportunitiesKanbanView") as { OpportunitiesKanbanView: never }
  const { ArchivedOpportunitiesSection } = load("../../components/crm/ArchivedOpportunitiesSection") as { ArchivedOpportunitiesSection: never }
  const { ClientsView } = load("../../components/crm/ClientsView") as { ClientsView: never }
  const { DashboardView } = load("../../components/crm/DashboardView") as { DashboardView: never }
  const { dealsForViewer } = load("../deal-amounts") as typeof import("../deal-amounts")
  const records = Object.entries(DEALS).map(([id, d]) => ({ id, contacts: [], web_links: [], docs: [], tags: [], created_at: AT, updated_at: AT, ...d, assigned_to: "" }))
  const pages = (session: User) => {
    const clients = dealsForViewer(records, session)
    const showAmounts = session === FOUNDER
    const archived = clients.map((c) => ({ ...c, is_archived: true, archived_at: AT }))
    const props = { clients, tasks: [], showAmounts, stats: null, pipeline: [], currentUser: null, searchQuery: "", archivedOpportunities: archived, assigneeFilter: "all" }
    const noop = new Proxy(props, { get: (t, k) => (k in t ? t[k as keyof typeof t] : undefined) })
    return [OpportunitiesKanbanView, ArchivedOpportunitiesSection, ClientsView, DashboardView].map((view) => renderToStaticMarkup(createElement(view, { ...noop } as never))).join("\n")
  }
  const hidden = pages(CRM_ONLY)
  assert.ok(hidden.includes("Spring film"))
  assert.doesNotMatch(hidden, /\$|NaN|undefined|Goals/)
  const shown = pages(FOUNDER)
  assert.match(shown, /\$/)
  assert.match(shown, /Goals/)
})

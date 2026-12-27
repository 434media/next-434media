/**
 * Offline. What a deal is worth is sent to the founder and to whoever created the deal, and to nobody else (TSK-179;
 * founder, 2026-12-27: "Similar to tasks, if someone creates the item, they should have full view and ownership of the
 * item they created."; lib/deal-amounts.ts).
 *
 * Every route that answers with a deal, or with a figure made from deals, is called here as the founder, a super admin who
 * is not the founder, a full admin, crm_only, an intern, and someone signed in under the founder's address without a
 * verified email. Three of them created records of their own. The other records lay traps: one with no creator, assigned
 * to crm_only by address; one whose creator is a display name; one the founder created. The raw answer is searched for
 * every figure and for every sum the deals could make, and what it holds must be exactly what that person may see. The
 * routes, the CRM reads, the 30-second list cache and the guard are the real ones, over an in-memory Firestore; only the
 * session and the outside services are replaced. Then: writes, the creator's stamp and the delete, the shared cache, the
 * stored digest, the emails, Ask and the pages. Every name, address and figure is invented.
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
import type { BrandGoal } from "../../components/crm/types"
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
const SUPER = person("super", "crm_super_admin")
const FULL = person("full", "full_admin")
const CRM_ONLY = person("crm", "crm_only")
const INTERN = person("intern", "intern")
const UNVERIFIED = person("founder", "crm_super_admin", false)
/** Everyone but the founder. The first is the reason the rule is an identity and not a role. */
const OTHERS: Record<string, User> = {
  "a super admin who is not the founder": SUPER,
  "a full admin": FULL,
  crm_only: CRM_ONLY,
  "an intern": INTERN,
  "the founder's address, unverified": UNVERIFIED,
}
const EVERYONE: Record<string, User> = { ...OTHERS, "the founder": FOUNDER }

let viewer: User | null = null
/** Who holds the deals permission. How it is read from the roster is lib/__tests__/deal-goals.test.ts. */
const dealMakers = new Set<string>()
const signedIn = async () => (viewer ? { session: viewer } : { error: "Unauthorized", status: 401 })
mockModule("../auth", {
  getSession: async () => viewer,
  isAuthorizedAdmin: () => true,
  hasFullAdmin: async (s: User) => s.role === "full_admin" || s.role === "crm_super_admin",
  canAccessSection: () => true,
  canMakeDeals: async (email: string) => dealMakers.has(email),
  requireAdmin: signedIn,
  requireFullAdmin: signedIn,
  requireSuperAdmin: signedIn,
})
mockModule("../founder-rows-server", { taskViewerOf: async () => ({ founder: false, name: viewer?.name, keys: { assignees: ["founder@example.test"] } }) })

// ── The invented deals ────────────────────────────────────────────────────────────────────────────────────────────

// canon: invented figure, on every line of this table
const OPEN = { pitch: 48123, retainer: 24171, lifetime: 96311 } // canon: invented figure
const SECOND = { pitch: 21407, retainer: 0, lifetime: 0 } // canon: invented figure
const WON = { pitch: 71904, retainer: 13117, lifetime: 88207 } // canon: invented figure
const OLDER = { pitch: 35507, retainer: 17093, lifetime: 64019 } // canon: invented figure
const NAMED = { pitch: 52961, retainer: 0, lifetime: 0 } // canon: invented figure
const FOUNDERS = { pitch: 83219, retainer: 0, lifetime: 0 } // canon: invented figure
const ACCOUNT = { pitch: 0, retainer: 11939, lifetime: 77743 } // canon: invented figure

const daysFromNow = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
const AT = daysFromNow(-3)
const DANA = { name: "Dana Example", company_name: "Example Works", email: "dana@example.test" }
const LEE = { name: "Lee Example", company_name: "Sample Museum", email: "lee@example.test" }
const DEAL = { status: "prospect", brand: "434 Media", is_opportunity: true }
const DEALS: Record<string, Record<string, unknown>> = {
  // The account the intern created, with other people's deals under it.
  "client-1": {
    ...DANA, status: "active", is_opportunity: false, source: "instagram", created_by: "intern@example.test", assigned_to: "Invented crm",
    monthly_retainer: ACCOUNT.retainer, lifetime_value: ACCOUNT.lifetime,
  },
  "deal-open": {
    ...DANA, ...DEAL, title: "Spring film", ref: "OPP-1001", source: "instagram", client_id: "client-1", disposition: "proposal",
    created_by: "crm@example.test", assigned_to: "Invented intern", next_followup_date: daysFromNow(-10).slice(0, 10),
    pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime,
  },
  // The same creator, stored with other spacing and capitals.
  "deal-second": { ...DANA, ...DEAL, title: "Summer film", ref: "OPP-1002", client_id: "client-1", disposition: "discovery", created_by: " CRM@Example.test ", assigned_to: "Invented full", pitch_value: SECOND.pitch },
  "deal-won": {
    ...DANA, ...DEAL, title: "Autumn film", ref: "OPP-1003", client_id: "client-1", disposition: "closed_won", created_by: "full@example.test", assigned_to: "Invented crm",
    pitch_value: WON.pitch, monthly_retainer: WON.retainer, lifetime_value: WON.lifetime,
  },
  // No creator on record, and assigned to crm_only by address. Stored under the names an old import used, which
  // normalizeClientData still reads.
  "deal-older": {
    ...LEE, ...DEAL, title: "Museum film", ref: "OPP-1004", disposition: "discovery", assigned_to: "crm@example.test",
    deal_value: OLDER.pitch, "Monthly Retainer": OLDER.retainer, ltv: OLDER.lifetime,
  },
  // A display name where an address belongs. Names are edited and shared, so it matches nobody.
  "deal-named": { ...LEE, ...DEAL, title: "Harbor film", ref: "OPP-1005", disposition: "discovery", created_by: "Invented crm", assigned_to: "Invented crm", pitch_value: NAMED.pitch },
  // The founder's own. A session under his address without a verified email does not open it.
  "deal-founders": { ...LEE, ...DEAL, title: "Winter film", ref: "OPP-1006", disposition: "proposal", created_by: "founder@example.test", assigned_to: "Invented super", pitch_value: FOUNDERS.pitch },
}
const AMOUNTS: Record<string, { pitch: number; retainer: number; lifetime: number }> = {
  "client-1": ACCOUNT, "deal-open": OPEN, "deal-second": SECOND, "deal-won": WON, "deal-older": OLDER, "deal-named": NAMED, "deal-founders": FOUNDERS,
}
const IDS = Object.keys(DEALS)
const OPPORTUNITIES = IDS.filter((id) => id !== "client-1")
/** The records whose amounts each person may see: what they created, and everything for the founder. */
const CREATED = new Map<User, string[]>([[FOUNDER, IDS], [CRM_ONLY, ["deal-open", "deal-second"]], [FULL, ["deal-won"]], [INTERN, ["client-1"]]])
const visibleTo = (who: User) => CREATED.get(who) ?? []

let db: MemoryFirestore
const stored = (id: string) => db.all("crm_clients").get(id) as Record<string, unknown>
const crm = () => load("../firestore-crm") as typeof import("../firestore-crm")
beforeEach(() => {
  db = world.reset()
  for (const [id, deal] of Object.entries(DEALS)) db.docs.set(`crm_clients/${id}`, { ...deal, created_at: AT, updated_at: AT })
  crm().invalidateCache()
  viewer = null
  dealMakers.clear()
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
const sorted = (...n: number[]) => [...new Set(n)].filter((x) => x > 0).sort((a, b) => a - b)
/** Every figure an answer could hold: each record's amounts, and the sum of any two or more deals' pitch values. */
const PITCHES = Object.values(AMOUNTS).map((a) => a.pitch).filter((n) => n > 0)
const SUMS = Array.from({ length: 2 ** PITCHES.length - 1 }, (_, i) => PITCHES.filter((__, bit) => ((i + 1) >> bit) & 1).reduce((sum, n) => sum + n, 0))
const FIGURES = sorted(...Object.values(AMOUNTS).flatMap((a) => Object.values(a)), ...SUMS)
/** The figures in a raw answer, grouped or not, whatever field or sentence they are in. */
const figuresIn = (raw: string) => FIGURES.filter((f) => [String(f), f.toLocaleString("en-US")].some((n) => new RegExp(`(?<![\\d,.])${n}(?!\\d)`).test(raw)))
/** Every amount in a raw answer: a field by its name, zero included, or a figure. */
const amountsIn = (raw: string): string[] => [...NAMES.filter((n) => raw.includes(`"${n}":`)), ...figuresIn(raw).map(String)]
/** The records an answer gives any amount field of, zero included. */
function recordsWithAmounts(raw: string): string[] {
  const ids = new Set<string>()
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk)
    if (!v || typeof v !== "object") return
    const { id } = v as { id?: unknown }
    if (typeof id === "string" && id in DEALS && Object.keys(v).some((k) => NAMES.includes(k))) ids.add(id)
    Object.values(v).forEach(walk)
  }
  walk(JSON.parse(raw))
  return [...ids]
}

type Handler = (r: NextRequest, ctx?: unknown) => Promise<Response>
type Answer = { status: number; raw: string }
const handler = (path: string, method: string) => (load(`../../app/api/${path}/route`) as Record<string, Handler>)[method]
const request = (path: string, init?: { method: string; body: unknown }) =>
  new NextRequest(`https://example.test/api/${path}`, init ? { method: init.method, body: JSON.stringify(init.body) } : undefined)
async function get(route: string, query = "", params?: Record<string, string>): Promise<Answer> {
  const res = await handler(route, "GET")(request(route + query), { params: Promise.resolve(params ?? {}) })
  return { status: res.status, raw: await res.text() }
}
async function write(method: "PUT" | "POST", body: Record<string, unknown>): Promise<Answer> {
  const res = await handler("admin/crm/clients", method)(request("admin/crm/clients", { method, body }))
  return { status: res.status, raw: await res.text() }
}
async function remove(id: string): Promise<Answer> {
  const res = await handler("admin/crm/clients", "DELETE")(new NextRequest(`https://example.test/api/admin/crm/clients?id=${id}`, { method: "DELETE" }))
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

/**
 * `has`: text every role's answer holds, so "no amounts" is never an empty answer. `whole`: the records it carries with
 * all three amounts, `pitch`: those it carries with the pitch value alone. `totals`: the sums it makes, each over the named
 * deals. `founder`: figures only his answer holds. Each person must get exactly the part made from what they may see.
 */
interface Case { name: string; call: () => Promise<Answer>; has: string[]; whole?: string[]; pitch?: string[]; totals?: string[][]; founder?: number[] }
const range = `?startDate=${daysFromNow(-30).slice(0, 10)}&endDate=${daysFromNow(1).slice(0, 10)}`
const UNDER_CLIENT = ["deal-open", "deal-second", "deal-won"]
const COLUMNS = [["deal-second", "deal-older", "deal-named"], ["deal-open", "deal-founders"], ["deal-won"]]
const CASES: Case[] = [
  { name: "clients: the list", call: () => get("admin/crm/clients"), has: ["Spring film", "Autumn film", "Museum film"], whole: IDS },
  { name: "clients: the list, past the cache", call: () => get("admin/crm/clients", "?fresh=1"), has: ["Spring film"], whole: IDS },
  ...IDS.map((id): Case => ({ name: `clients: one by id, ${id}`, call: () => get("admin/crm/clients", `?id=${id}`), has: [String(DEALS[id].title ?? "Example Works")], whole: [id] })),
  { name: "clients: by status", call: () => get("admin/crm/clients", "?status=prospect"), has: ["Spring film", "Museum film"], whole: OPPORTUNITIES },
  { name: "opportunities: the list", call: () => get("admin/crm/opportunities"), has: ["Spring film", "Autumn film"], pitch: OPPORTUNITIES },
  ...OPPORTUNITIES.map((id): Case => ({ name: `opportunities: one by id, ${id}`, call: () => get("admin/crm/opportunities", `?id=${id}`), has: [String(DEALS[id].title)], pitch: [id] })),
  { name: "opportunities: by stage", call: () => get("admin/crm/opportunities", "?stage=closed_won"), has: ["Autumn film"], pitch: ["deal-won"] },
  { name: "opportunities: by client", call: () => get("admin/crm/opportunities", "?client_id=client-1"), has: ["Spring film"], pitch: UNDER_CLIENT },
  { name: "opportunities: the pipeline", call: () => get("admin/crm/opportunities", "?view=pipeline"), has: ["Spring film", "Closed Won"], pitch: OPPORTUNITIES, totals: COLUMNS },
  { name: "the dashboard: totals, pipeline, recent activity", call: () => get("admin/crm"), has: ["Spring film", "recentActivity", "stats"], whole: IDS, totals: [...COLUMNS, OPPORTUNITIES.filter((id) => id !== "deal-won")] },
  { name: "the client 360", call: () => get("admin/crm/clients/[id]/360", "", { id: "client-1" }), has: ["Spring film", "opportunitiesWon", "Opportunity created"], whole: ["client-1"], pitch: UNDER_CLIENT, totals: [["deal-open", "deal-second"], ["deal-won"]] },
  { name: "analytics: events", call: () => get("analytics", "?endpoint=events"), has: ["sign_up", "opportunity_won", '"eventValue":7'], founder: [WON.pitch] },
  { name: "analytics: conversions", call: () => get("analytics", "?endpoint=conversions"), has: ["sign_up", "opportunity_won"], founder: [WON.pitch] },
  // These read whole deals and answer without their amounts, for the founder too.
  { name: "the funnel KPIs", call: () => get("admin/kpis/funnel"), has: ["kpis"] },
  { name: "the follow-up queue", call: () => get("admin/followups"), has: ["Spring film"] },
  { name: "leads from Instagram", call: () => get("admin/instagram/attributed-leads", range), has: ["Dana Example"] },
  { name: "the brand goals, without the deals permission", call: () => get("admin/crm/brand-goals"), has: ["annualGoal"] },
]

/** Exactly the figures this person may see in a case's answer. */
function expected(c: Case, who: User): number[] {
  const seen = (ids: string[] = []) => ids.filter((id) => visibleTo(who).includes(id))
  return sorted(
    ...seen(c.whole).flatMap((id) => Object.values(AMOUNTS[id])),
    ...seen(c.pitch).map((id) => AMOUNTS[id].pitch),
    ...(c.totals ?? []).map((ids) => seen(ids).reduce((sum, id) => sum + AMOUNTS[id].pitch, 0)),
    ...(who === FOUNDER ? c.founder ?? [] : []),
  )
}

for (const c of CASES) {
  test(`${c.name}: each person is sent the amounts of what they created, and the founder all of them`, () => quietly(async () => {
    // The founder last: straight after the others, so from the list cache they read, his answer is whole.
    for (const [who, session] of Object.entries(EVERYONE)) {
      viewer = session
      const { status, raw } = await c.call()
      assert.equal(status, 200, `${who}: ${raw.slice(0, 200)}`)
      for (const text of c.has) assert.ok(raw.includes(text), `${who} still gets ${text}`)
      assert.deepEqual(figuresIn(raw), expected(c, session), who)
      assert.deepEqual(recordsWithAmounts(raw).filter((id) => !visibleTo(session).includes(id)), [], `${who}: not even a zero in the place of one`)
      if (expected(c, session).length === 0) assert.deepEqual(amountsIn(raw), [], who)
    }
    viewer = null
    assert.ok([401, 403].includes((await c.call()).status), "nobody signed in")
  }))
}

test("a total for anyone but the founder counts their own deals, says so, and is left out when none is theirs", () => quietly(async () => {
  type Column = { stage: string; totalValue?: number }
  type Totals = { amounts_scope: string; stats: { pipelineValue?: number; closedWonValue?: number }; pipeline: Column[] }
  const read = async (who: User, call: () => Promise<Answer>) => ((viewer = who), JSON.parse((await call()).raw) as Totals)
  const column = (d: { pipeline: Column[] }, stage: string) => d.pipeline.find((p) => p.stage === stage) as Column
  const dashboard = () => get("admin/crm")
  const board = () => get("admin/crm/opportunities", "?view=pipeline")

  const mine = await read(CRM_ONLY, dashboard)
  assert.equal(mine.stats.pipelineValue, OPEN.pitch + SECOND.pitch)
  assert.ok(!("closedWonValue" in mine.stats), "somebody else's win is not a zero")
  for (const call of [dashboard, board]) {
    const d = await read(CRM_ONLY, call)
    assert.equal(d.amounts_scope, "own")
    assert.equal(column(d, "proposal").totalValue, OPEN.pitch, "the founder's deal in the same column is not counted")
    assert.equal(column(d, "discovery").totalValue, SECOND.pitch)
    assert.ok(!("totalValue" in column(d, "closed_won")))
    assert.deepEqual(amountsIn(JSON.stringify(await read(SUPER, call))), [])
    const his = await read(FOUNDER, call)
    assert.equal(his.amounts_scope, "all")
    assert.equal(column(his, "discovery").totalValue, SECOND.pitch + OLDER.pitch + NAMED.pitch)
  }
  const his = await read(FOUNDER, dashboard)
  assert.equal(his.stats.pipelineValue, OPEN.pitch + SECOND.pitch + OLDER.pitch + NAMED.pitch + FOUNDERS.pitch)
  assert.equal(his.stats.closedWonValue, WON.pitch)
}))

test("the client 360 follows each record's own creator: the account, each deal under it, its timeline and its totals", () => quietly(async () => {
  type View = { amounts_scope: string; client: Record<string, unknown>; opportunities: { id: string; value?: number }[]; summary: { pipelineValue?: number; wonValue?: number }; timeline: unknown[] }
  const view = async (who: User) => ((viewer = who), (JSON.parse((await get("admin/crm/clients/[id]/360", "", { id: "client-1" })).raw) as { data: View }).data)
  const values = (v: View) => Object.fromEntries(v.opportunities.map((o) => [o.id, o.value]))
  const timeline = (v: View) => figuresIn(JSON.stringify(v.timeline))

  const account = await view(INTERN)
  assert.equal(account.client.lifetime_value, ACCOUNT.lifetime, "whoever created the account sees the account's amounts")
  assert.deepEqual(values(account), { "deal-open": undefined, "deal-second": undefined, "deal-won": undefined }, "and none of the deals under it")
  assert.deepEqual(timeline(account), [])
  assert.ok(!("pipelineValue" in account.summary) && !("wonValue" in account.summary))

  const seller = await view(CRM_ONLY)
  assert.ok(!("lifetime_value" in seller.client))
  assert.deepEqual(values(seller), { "deal-open": OPEN.pitch, "deal-second": SECOND.pitch, "deal-won": undefined })
  assert.deepEqual(timeline(seller), sorted(OPEN.pitch, SECOND.pitch))
  assert.equal(seller.summary.pipelineValue, OPEN.pitch + SECOND.pitch)
  assert.ok(!("wonValue" in seller.summary))
  assert.equal(seller.amounts_scope, "own")

  const his = await view(FOUNDER)
  assert.deepEqual(values(his), { "deal-open": OPEN.pitch, "deal-second": SECOND.pitch, "deal-won": WON.pitch })
  assert.deepEqual([his.amounts_scope, his.summary.wonValue], ["all", WON.pitch])
}))

test("the clients answer says whose amounts it carries, so a total made from it can be labeled", () => quietly(async () => {
  for (const q of ["", "?id=deal-open", "?status=prospect"]) {
    for (const session of Object.values(EVERYONE)) {
      viewer = session
      assert.equal(JSON.parse((await get("admin/crm/clients", q)).raw).amounts_scope, session === FOUNDER ? "all" : "own", q)
    }
  }
}))

test("who counts as a deal's creator: the same sign-in address, and nothing else", () => {
  const { canSeeDealAmounts, isDealCreator, dealCreatorStamp } = load("../deal-amounts") as typeof import("../deal-amounts")
  const same = ["crm@example.test", " CRM@Example.TEST "]
  const not = [undefined, null, "", "   ", "Invented crm", "crm", "crm@example.test.invalid", "full@example.test", 7, ["crm@example.test"], { address: "crm@example.test" }]
  for (const created_by of same) assert.equal(canSeeDealAmounts(CRM_ONLY, { created_by }), true, String(created_by))
  for (const created_by of not) assert.equal(canSeeDealAmounts(CRM_ONLY, { created_by }), false, JSON.stringify(created_by))
  // A session without an address owns nothing, least of all a deal without a creator.
  for (const email of ["", "  "]) for (const created_by of [undefined, "", "  "]) assert.equal(isDealCreator({ ...CRM_ONLY, email }, { created_by }), false)
  assert.equal(canSeeDealAmounts(null, { created_by: "crm@example.test" }), false)
  assert.equal(canSeeDealAmounts(CRM_ONLY, null), false)
  // Assignment, and every other field that names a person, decides nothing.
  assert.equal(canSeeDealAmounts(CRM_ONLY, { assigned_to: "crm@example.test", owner: "crm@example.test", updated_by: "crm@example.test", email: "crm@example.test" }), false)
  // The founder sees them all, his own included, and only through his verified sign-in.
  assert.equal(canSeeDealAmounts(FOUNDER, {}), true)
  assert.equal(canSeeDealAmounts(UNVERIFIED, { created_by: "founder@example.test" }), false)
  assert.deepEqual([" CRM@Example.test ", "", "  ", null].map(dealCreatorStamp), [{ created_by: "crm@example.test" }, {}, {}, {}])
})

test("with no founder configured, no one is sent an amount, creators included", () => quietly(async () => {
  const configured = process.env.ADMIN_FOUNDER_EMAIL
  try {
    for (const value of [undefined, "", "not-an-address"]) {
      if (value === undefined) delete process.env.ADMIN_FOUNDER_EMAIL
      else process.env.ADMIN_FOUNDER_EMAIL = value
      for (const session of [FOUNDER, CRM_ONLY]) {
        viewer = session
        for (const c of CASES) assert.deepEqual(amountsIn((await c.call()).raw), [], `${c.name}, setting ${value}`)
      }
    }
  } finally {
    process.env.ADMIN_FOUNDER_EMAIL = configured
  }
}))

test("a brand goal's progress goes to a holder of the deals permission, and holds no total", () => quietly(async () => {
  const goals = async (who: User) => ((viewer = who), JSON.parse((await get("admin/crm/brand-goals")).raw) as { goals: BrandGoal[] }).goals
  for (const session of Object.values(EVERYONE)) assert.ok((await goals(session)).every((g) => !("progress" in g)), session.email)
  dealMakers.add(CRM_ONLY.email).add(FULL.email).add(FOUNDER.email)
  const target = (await goals(FOUNDER)).find((g) => g.brand === "434 Media")?.annualGoal as number
  const percent_won = Math.round((WON.pitch / target) * 100)
  const own = (gs: BrandGoal[]) => gs.find((g) => g.brand === "434 Media")?.progress
  assert.deepEqual(own(await goals(CRM_ONLY)), { percent_won }, "none of the year's wins is theirs")
  assert.deepEqual(own(await goals(FULL)), { percent_won, own_won: WON.pitch })
  assert.ok((await goals(FOUNDER)).every((g) => !("progress" in g)), "his page adds up the deals it holds")
  assert.ok((await goals(INTERN)).every((g) => !("progress" in g)))
}))

// ── Writes ────────────────────────────────────────────────────────────────────────────────────────────────────────

const AMOUNTS_STORED = ["pitch_value", "monthly_retainer", "lifetime_value", "deal_value", "retainer", "Monthly Retainer", "ltv", "Lifetime Value"]
const amountsOf = (id: string) => Object.fromEntries(Object.entries(stored(id)).filter(([k]) => AMOUNTS_STORED.some((n) => k === n || k.startsWith(`${n}.`))))

test("a save by anyone but the creator goes through and keeps the stored amounts, whatever the form sends for them", () => quietly(async () => {
  const forms: Record<string, Record<string, unknown>> = {
    "no amounts": {},
    zeros: { pitch_value: 0, monthly_retainer: 0, lifetime_value: 0 },
    "an old value": { pitch_value: 1, monthly_retainer: 2, lifetime_value: 3 },
    "cleared fields": { pitch_value: null, monthly_retainer: "", lifetime_value: null },
    "the older names": { deal_value: 1, retainer: 1, "Monthly Retainer": 1, ltv: 1, "Lifetime Value": 1 },
    "a path into a field": { "pitch_value.x": 1 },
  }
  for (const [who, session] of Object.entries(OTHERS)) {
    for (const id of OPPORTUNITIES.filter((o) => !visibleTo(session).includes(o))) {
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
  assert.deepEqual(figuresIn((await get("admin/crm/clients", "?id=deal-open")).raw), sorted(...Object.values(OPEN)))
}))

test("whoever created a deal changes its amounts, closes it and hands it on, and it stays theirs", () => quietly(async () => {
  viewer = CRM_ONLY
  const priced = await write("PUT", { id: "deal-open", pitch_value: NAMED.pitch, monthly_retainer: OLDER.retainer })
  assert.equal(priced.status, 200)
  assert.deepEqual(amountsOf("deal-open"), { pitch_value: NAMED.pitch, monthly_retainer: OLDER.retainer, lifetime_value: OPEN.lifetime })
  assert.deepEqual(figuresIn(priced.raw), sorted(NAMED.pitch, OLDER.retainer, OPEN.lifetime), "the answer carries them")
  assert.equal((await write("PUT", { id: "deal-open", disposition: "closed_won", assigned_to: "Invented full" })).status, 200)
  const { disposition, assigned_to, created_by } = stored("deal-open")
  assert.deepEqual({ disposition, assigned_to, created_by }, { disposition: "closed_won", assigned_to: "Invented full", created_by: "crm@example.test" })
  assert.ok(figuresIn((await get("admin/crm/clients", "?id=deal-open")).raw).includes(NAMED.pitch), "handed on, it is still theirs to see")
  viewer = FULL
  assert.deepEqual(amountsIn((await get("admin/crm/clients", "?id=deal-open")).raw), [], "whoever it is handed to sees none")
}))

test("the founder changes an amount on anyone's deal, and his answer carries it", () => quietly(async () => {
  viewer = FOUNDER
  const { status, raw } = await write("PUT", { id: "deal-open", pitch_value: WON.pitch })
  assert.equal(status, 200)
  assert.equal(stored("deal-open").pitch_value, WON.pitch)
  assert.equal(stored("deal-open").monthly_retainer, OPEN.retainer)
  assert.ok(figuresIn(raw).includes(WON.pitch))
}))

test("assigning a deal to yourself reveals nothing", () => quietly(async () => {
  viewer = CRM_ONLY
  for (const id of ["deal-won", "deal-older", "deal-founders"]) {
    for (const assigned_to of [CRM_ONLY.name, CRM_ONLY.email]) {
      const { status, raw } = await write("PUT", { id, assigned_to, pitch_value: 1 })
      assert.equal(status, 200)
      assert.equal(stored(id).assigned_to, assigned_to)
      for (const answer of [raw, (await get("admin/crm/clients", `?id=${id}`)).raw, (await get("admin/crm/opportunities", `?id=${id}`)).raw]) assert.deepEqual(amountsIn(answer), [], id)
    }
  }
}))

test("no request sets or changes who created a deal, not even the founder's", () => quietly(async () => {
  for (const [who, session] of Object.entries(EVERYONE)) {
    const claims: Record<string, unknown>[] = [{ created_by: session.email }, { created_by: null }, { created_by: "" }, { "created_by.x": session.email }, { created_by: { x: session.email } }]
    for (const claim of claims) {
      const label = `${who}: ${JSON.stringify(claim)}`
      viewer = session
      for (const id of OPPORTUNITIES) {
        const { status, raw } = await write("PUT", { id, title: "Claimed", ...claim })
        assert.equal(status, 200, label)
        assert.equal(stored(id).created_by, DEALS[id].created_by, `${label} on ${id}`)
        assert.ok(!Object.keys(stored(id)).some((k) => k.startsWith("created_by.")), `${label} on ${id}`)
        if (!visibleTo(session).includes(id)) assert.deepEqual(amountsIn(raw), [], `${label} on ${id}`)
      }
      const made = JSON.parse((await write("POST", { name: "Dana Example", is_opportunity: true, ...claim })).raw) as { client: { id: string } }
      assert.equal(stored(made.client.id).created_by, session.email, `${label}: a new deal is its creator's`)
    }
    const made = JSON.parse((await write("POST", { name: "Dana Example", created_by: "someone.else@example.test" })).raw) as { client: { id: string } }
    assert.equal(stored(made.client.id).created_by, session.email, `${who} cannot create as someone else`)
  }
  // The store itself refuses it, whichever route or script calls it.
  const { createClient, updateClient } = crm()
  const made = await createClient({ name: "Dana Example", status: "prospect", created_by: "crm@example.test", "created_by.x": "crm@example.test" } as never, null)
  assert.ok(!Object.keys(stored(made.id)).some((k) => k.startsWith("created_by")), "no session, no creator")
  await updateClient(made.id, { title: "Claimed", created_by: "crm@example.test" } as never)
  assert.ok(!("created_by" in stored(made.id)))
}))

test("whoever creates a deal types its amounts and sees them after saving, and nobody else does", () => quietly(async () => {
  for (const [who, session] of Object.entries(OTHERS)) {
    viewer = session
    const { status, raw } = await write("POST", { name: "Dana Example", title: `New by ${who}`, is_opportunity: true, disposition: "discovery", assigned_to: "Invented crm", pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime })
    assert.equal(status, 201, who)
    const { id } = (JSON.parse(raw) as { client: { id: string } }).client
    assert.deepEqual(amountsOf(id), { pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime }, who)
    // Under the founder's address without a verified email the deal is his, and only his verified sign-in opens it.
    const mine = session === UNVERIFIED ? [] : sorted(...Object.values(OPEN))
    assert.deepEqual(figuresIn(raw), mine, `${who}: the answer`)
    assert.deepEqual(figuresIn((await get("admin/crm/clients", `?id=${id}`)).raw), mine, `${who}: read again`)
    for (const other of Object.values(OTHERS).filter((o) => o !== session)) {
      viewer = other
      assert.deepEqual(amountsIn((await get("admin/crm/clients", `?id=${id}`)).raw), [], `${other.email} on the one by ${who}`)
    }
  }
  viewer = FOUNDER
  assert.ok(figuresIn((await write("POST", { name: "Dana Example", pitch_value: OPEN.pitch })).raw).includes(OPEN.pitch))
}))

test("converting a lead makes whoever converted it the deal's creator, whatever the request says", () => quietly(async () => {
  let n = 0
  for (const [who, session] of Object.entries(EVERYONE)) {
    const id = `lead-${++n}`
    db.docs.set(`leads/${id}`, { ...LEE, status: "engaged", source: "manual", assigned_to: "Invented crm", created_by: "someone.else@example.test", created_at: AT, updated_at: AT })
    viewer = session
    const res = await handler("admin/leads/[id]/convert", "POST")(request(`admin/leads/${id}/convert`, { method: "POST", body: { created_by: "crm@example.test" } }), { params: Promise.resolve({ id }) })
    const raw = await res.text()
    assert.equal(res.status, 200, `${who}: ${raw}`)
    const { client } = JSON.parse(raw) as { client: { id: string } }
    assert.deepEqual([stored(client.id).created_by, stored(client.id).is_opportunity], [session.email, true], who)
    if (session === UNVERIFIED) assert.deepEqual(amountsIn(JSON.stringify(client)), [], "the answer follows the rule too")
    // It has no amount yet: its creator is sent the empty field, so the form can offer it, and nobody else is.
    assert.equal("pitch_value" in JSON.parse((await get("admin/crm/clients", `?id=${client.id}`)).raw).client, session !== UNVERIFIED, who)
  }
}))

test("a win recorded by staff still reports its stored amount to analytics, on the server only", () => quietly(async () => {
  viewer = INTERN
  const { raw } = await write("PUT", { id: "deal-open", disposition: "closed_won", pitch_value: 0 })
  assert.deepEqual(amountsIn(raw), [])
  assert.deepEqual(wonEvents.map((e) => e.value), [OPEN.pitch])
}))

test("a creator deletes their own deal; below full admin nobody deletes another's, or an account", () => quietly(async () => {
  for (const session of [CRM_ONLY, INTERN]) {
    viewer = session
    const theirs = session === CRM_ONLY ? visibleTo(CRM_ONLY) : [] // The intern created client-1, but an account is not a deal.
    for (const id of IDS.filter((i) => !theirs.includes(i))) {
      const { status, raw } = await remove(id)
      assert.equal(status, 403, `${session.email} on ${id}`)
      assert.deepEqual(amountsIn(raw), [])
      assert.ok(stored(id), `${id} is still there`)
    }
    assert.equal((await remove("no-such-deal")).status, 403)
  }
  viewer = CRM_ONLY
  for (const id of visibleTo(CRM_ONLY)) {
    assert.equal((await remove(id)).status, 200, id)
    assert.equal(stored(id), undefined, `${id} is gone`)
  }
  viewer = FULL
  assert.equal((await remove("deal-named")).status, 200, "a full admin still deletes any")
  viewer = null
  assert.equal((await remove("deal-won")).status, 401)
  assert.ok(stored("deal-won"))
}))

test("a creator's delete is refused, like anyone's, while a task points at the deal", () => quietly(async () => {
  db.docs.set("crm_meta/task_migration", { completed: true })
  db.docs.set("crm_tasks/task-1", { title: "Call Dana", status: "not_started", opportunity_id: "deal-open", assigned_to: "Invented crm", created_at: AT, updated_at: AT })
  crm().invalidateTaskMigrationFlag()
  try {
    viewer = CRM_ONLY
    const { status, raw } = await remove("deal-open")
    assert.equal(status, 409, raw)
    assert.ok(stored("deal-open"))
    assert.equal((await remove("deal-second")).status, 200)
  } finally {
    crm().invalidateTaskMigrationFlag()
  }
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
  assert.ok(figuresIn((await get("admin/crm/clients")).raw).includes(OPEN.pitch))
}))

test("the helper answers with copies: a frozen record is left as it was", () => {
  const { dealForViewer, dealsForViewer, pipelineForViewer, totalForViewer, dealUpdatesFrom, analyticsEventsForViewer } = load("../deal-amounts") as typeof import("../deal-amounts")
  const deal = Object.freeze({ id: "d", title: "Spring film", value: OPEN.pitch, pitch_value: OPEN.pitch, created_by: "seller@example.test" })
  const column = Object.freeze({ stage: "proposal", totalValue: OPEN.pitch, opportunities: Object.freeze([deal]) as unknown as (typeof deal)[] })
  const hidden = { id: "d", title: "Spring film", created_by: "seller@example.test" }
  for (const session of [...Object.values(OTHERS), null]) {
    assert.deepEqual(dealForViewer(deal, session), hidden)
    assert.deepEqual(dealsForViewer([deal], session), [hidden])
    assert.equal(JSON.stringify(pipelineForViewer([column], session)), JSON.stringify([{ stage: "proposal", opportunities: [hidden] }]))
    assert.equal(totalForViewer([deal], session, (d) => d.value), undefined)
    assert.deepEqual(dealUpdatesFrom({ title: "x", pitch_value: 0 }, session, deal), { title: "x" })
  }
  for (const session of [FOUNDER, person("seller", "crm_only")]) {
    assert.deepEqual(dealForViewer(deal, session), deal)
    assert.notEqual(dealForViewer(deal, session), deal)
    assert.deepEqual(dealUpdatesFrom({ pitch_value: 0 }, session, deal), { pitch_value: 0 })
    assert.equal(totalForViewer([deal], session, (d) => d.value), OPEN.pitch)
  }
  assert.equal(totalForViewer([], FOUNDER, () => 1), 0, "his total over no deals is a real zero")
  // An events answer without the won event keeps its totals: they are not made from deals.
  const plain = { data: [{ eventName: "sign_up", eventValue: 3 }], totalRevenue: 3 }
  assert.deepEqual(analyticsEventsForViewer(plain, CRM_ONLY), plain)
})

// ── Stored and emailed copies ─────────────────────────────────────────────────────────────────────────────────────

test("the weekly digest, the stale-deal email and the follow-up email carry no amount, nor do their run records", () => quietly(async () => {
  db.docs.set("team_members/m1", { name: "Invented intern", email: "intern@example.test", isActive: true })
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

test("Ask and the 434 connector find a deal without its amounts, its creator included, and moving its stage keeps them", () => quietly(async () => {
  // The connector's find is the same reader (lib/connector-434/tools.ts; lib/ask/server.ts liveAskData).
  const { liveAskData, liveApply } = load("../ask/server") as typeof import("../ask/server")
  for (const [who, session] of Object.entries(EVERYONE)) {
    const data = liveAskData(session, { founder: session === FOUNDER } as never)
    const found = JSON.stringify([await data.find("film", ["opportunities"]), await data.find("OPP-1001", ["opportunities"]), await data.stageTarget("opportunity", "deal-open")])
    assert.ok(found.includes("Spring film"), who)
    assert.deepEqual(amountsIn(found), [], who)
  }
  const before = amountsOf("deal-open")
  await liveApply(CRM_ONLY, { founder: false } as never)("opportunity", "deal-open", "discovery")
  assert.equal(stored("deal-open").disposition, "discovery")
  assert.equal(stored("deal-open").created_by, "crm@example.test")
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
  const HELPER = /\b(dealForViewer|dealsForViewer|pipelineForViewer|totalForViewer)\s*\(/
  const readers = ["app/api", "lib/connector-434", "lib/ask"].flatMap((d) => walk(join(root, d)))
    .map((p) => ({ path: relative(root, p).split(sep).join("/"), src: readFileSync(p, "utf8") }))
    .filter((f) => /firestore-crm|customer-360/.test(f.src) && READS.test(f.src))
  const unfiltered = readers.filter((f) => !HELPER.test(f.src) && !(f.path === "app/api/admin/crm/clients/[id]/360/route.ts" && f.src.includes("getCustomer360(id, session)"))).map((f) => f.path)
  assert.deepEqual(unfiltered.sort(), Object.keys(NO_AMOUNT_IN_ANSWER).sort())
  assert.ok(readers.length > unfiltered.length)
})

// ── The pages ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("the pages draw the amounts they were sent, label a person's own totals, and put nothing where one is hidden", () => {
  mockModule("next/navigation", { useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/admin/opportunities" })
  const seed = (load("../../components/crm/types") as typeof import("../../components/crm/types")).BRAND_GOALS
  let goals: BrandGoal[] = seed
  mockModule("../../hooks/useBrandGoals", { useBrandGoals: () => ({ goals, isLoading: false, refetch: () => {} }) })
  const { amountsScope, dealsForViewer } = load("../deal-amounts") as typeof import("../deal-amounts")
  const VIEWS = ["OpportunitiesKanbanView", "ArchivedOpportunitiesSection", "ClientsView", "DashboardView"] as const
  // As the clients route answers: every record has a pitch value, 0 when none is stored, and nobody is filtered out.
  const records = Object.entries(DEALS).map(([id, d]) => ({ id, contacts: [], web_links: [], docs: [], tags: [], created_at: AT, updated_at: AT, pitch_value: AMOUNTS[id].pitch, ...d, assigned_to: "" }))
  const pages = (session: User) => {
    const clients = dealsForViewer(records, session)
    const archivedOpportunities = clients.map((c) => ({ ...c, is_archived: true, archived_at: AT }))
    const props = { clients, tasks: [], allAmounts: amountsScope(session) === "all", stats: null, pipeline: [], currentUser: null, searchQuery: "", archivedOpportunities, assigneeFilter: "all", sourceFilter: "all" }
    const text = (name: string) =>
      renderToStaticMarkup(createElement((load(`../../components/crm/${name}`) as Record<string, never>)[name], props as never)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
    const drawn = Object.fromEntries(VIEWS.map((name) => [name, text(name)])) as Record<(typeof VIEWS)[number], string>
    return { ...drawn, all: Object.values(drawn).join("\n") }
  }

  // Nothing of their own: no figure, no label, no goals.
  const none = pages(SUPER)
  assert.ok(none.all.includes("Spring film"))
  assert.doesNotMatch(none.all, /\$|NaN|undefined|Goals|[Yy]our deals/)

  // Two open deals of their own: those figures only, and each total says whose it is.
  const mine = pages(CRM_ONLY)
  assert.match(mine.OpportunitiesKanbanView, /Your deals \$48\.1K/) // canon: invented figure
  assert.match(mine.OpportunitiesKanbanView, /Your deals \$21\.4K/) // canon: invented figure
  assert.match(mine.ClientsView, /your deals \$69,530/) // canon: invented figure
  assert.doesNotMatch(mine.ArchivedOpportunitiesSection, /your deals/, "no win or loss of theirs")
  assert.doesNotMatch(mine.all, new RegExp(["\\$0(?!\\.)", "NaN", "undefined", "Goals", ...[WON, OLDER, NAMED, FOUNDERS].map((a) => `\\$${Math.floor(a.pitch / 1000)}`)].join("|")))
  assert.match(pages(FULL).ArchivedOpportunitiesSection, /your deals: \$71\.9K won/) // canon: invented figure

  const his = pages(FOUNDER)
  assert.match(his.all, /Goals/)
  assert.match(his.OpportunitiesKanbanView, /\$131\.3K/, "a column's total over everyone's deals") // canon: invented figure
  assert.doesNotMatch(his.all, /[Yy]our deals/)

  // A holder of the deals permission: the goal, the percent, and their own wins where they have any.
  goals = seed.map((g, i) => ({ ...g, progress: i === 0 ? { percent_won: 37, own_won: WON.pitch } : { percent_won: 12 } }))
  const holder = pages(SUPER)
  assert.match(holder.DashboardView, /37% of goal won this year/)
  assert.match(holder.DashboardView, /12% of goal won this year/)
  assert.equal(holder.DashboardView.match(/\$71\.9K from your deals/g)?.length, 1, "and nothing in the place of a win they do not have") // canon: invented figure
  assert.match(holder.OpportunitiesKanbanView, /37%/)
  assert.doesNotMatch(holder.all, /in pipeline|NaN|undefined|\$0(?!\.)/)
})

test("the deal form offers the amount on a new deal and where it was sent, and nowhere else", () => {
  mockModule("../../components/admin/DetailDrawer", { DetailDrawer: ({ children }: { children: never }) => createElement("form", null, children) })
  mockModule("../../hooks/useTeamMembers", { useTeamMembers: () => ({ teamMembers: [], members: [], isLoading: false }) })
  const { OpportunityDetailDrawer } = load("../../components/crm/OpportunityDetailDrawer") as { OpportunityDetailDrawer: never }
  const formData = {
    company_name: "Example Works", existing_company_id: "deal-open", linked_company_id: null, contacts: [], title: "Spring film", status: "prospect", brand: "434 Media", pitch_value: "",
    next_followup_date: "", assigned_to: "", notes: "", source: "", is_opportunity: true, disposition: "proposal", doc: "", web_links: [], docs: [],
  }
  const form = (isEditing: boolean, amountSent: boolean) =>
    renderToStaticMarkup(createElement(OpportunityDetailDrawer, { open: true, isSaving: false, isEditing, amountSent, formData, existingClients: [], onFormChange() {}, onSave() {}, onClose() {} } as never))
  assert.match(form(false, false), /Pitch Value/)
  assert.match(form(true, true), /Pitch Value/)
  const hidden = form(true, false)
  assert.ok(hidden.includes("Spring film"), "the form itself is drawn")
  assert.doesNotMatch(hidden, /Pitch Value|\$/)
})

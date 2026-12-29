/**
 * Offline. A deal reaches the founder, whoever created it and whoever it is assigned to, whole, and for anyone else it is
 * not there (TSK-179; founder, 2026-12-27: "any person with the sales/opp/deal making role, should see the value of their
 * deals", and a salesperson sees "only the deals they they have created or assigned to them"; lib/deal-owners.ts,
 * lib/deal-amounts.ts).
 *
 * Every route that answers with a deal, or with a figure or a count made from deals, is called here as the founder, a
 * deal's creator, its assignee, and people it does not concern: a super admin who is not the founder, a full admin, an
 * intern, and someone signed in under the founder's address without a verified email. Some deals lay traps: an assignee
 * stored by name alone, a name where an address belongs, no creator, the founder's own. The raw answer is searched for
 * every deal's id, title and reference, for every figure and for every sum the deals could make, and what it holds must be
 * exactly what that person may see. The routes, the CRM reads, the 30-second list cache and the guard are the real ones,
 * over an in-memory Firestore; only the session and the outside services are replaced. Then: writes, the two owners'
 * addresses, the delete, the shared cache, the emails, Ask and the pages. Every name, address and figure is invented.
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
const CREATOR = person("creator", "crm_only")
const ASSIGNEE = person("assignee", "crm_only")
const INTERN = person("intern", "intern")
const UNVERIFIED = person("founder", "crm_super_admin", false)
/** Everyone but the founder. The first is the reason the rule is an identity and not a role. */
const OTHERS: Record<string, User> = {
  "a super admin who is not the founder": SUPER,
  "a full admin": FULL,
  "the creator": CREATOR,
  "the assignee": ASSIGNEE,
  "an intern": INTERN,
  "the founder's address, unverified": UNVERIFIED,
}
const EVERYONE: Record<string, User> = { ...OTHERS, "the founder": FOUNDER }
/** The roster an assignee's name is looked up in: the people above, two by one name, one who left. */
const ROSTER = [...[FOUNDER, SUPER, FULL, CREATOR, ASSIGNEE, INTERN].map(({ email, name, role }) => ({ email, name, role, isActive: true })),
  { email: "twin.one@example.test", name: "Invented twin", role: "crm_only", isActive: true },
  { email: "twin.two@example.test", name: "Invented Twin", role: "crm_only", isActive: true },
  { email: "gone@example.test", name: "Invented gone", role: "crm_only", isActive: false },
]

let viewer: User | null = null
const signedIn = async () => (viewer ? { session: viewer } : { error: "Unauthorized", status: 401 })
mockModule("../auth", {
  __esModule: true,
  getSession: async () => viewer,
  getSessionWithExpiry: async () => (viewer ? { user: viewer, expiresAt: 0 } : null),
  setSession: async (user: User) => void (viewer = user),
  withProfileChanges: (user: User, changes: Partial<User>) => ({ ...user, ...changes }),
  isAuthorizedAdmin: () => true,
  hasFullAdmin: async (s: User) => s.role === "full_admin" || s.role === "crm_super_admin",
  canAccessSection: () => true,
  requireAdmin: signedIn,
  requireFullAdmin: signedIn,
  requireSuperAdmin: signedIn,
})
mockModule("../founder-rows-server", { taskViewerOf: async () => ({ founder: false, name: viewer?.name, keys: { assignees: ["founder@example.test"] } }) })

// ── The invented deals ────────────────────────────────────────────────────────────────────────────────────────────

const OPEN = { pitch: 48123, retainer: 24171, lifetime: 96311 } // canon: invented figure
const SECOND = { pitch: 21407, retainer: 0, lifetime: 0 } // canon: invented figure
const WON = { pitch: 71904, retainer: 13117, lifetime: 88207 } // canon: invented figure
const OLDER = { pitch: 35507, retainer: 17093, lifetime: 64019 } // canon: invented figure
const NAMED = { pitch: 52961, retainer: 0, lifetime: 0 } // canon: invented figure
const FOUNDERS = { pitch: 83219, retainer: 0, lifetime: 0 } // canon: invented figure
const ACCOUNT = { pitch: 0, retainer: 11939, lifetime: 77743 } // canon: invented figure
const SECOND_ACCOUNT = { pitch: 0, retainer: 14143, lifetime: 0 } // canon: invented figure

const daysFromNow = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
const AT = daysFromNow(-3)
const DEAL = { status: "prospect", brand: "434 Media", is_opportunity: true, source: "instagram", next_followup_date: daysFromNow(-10).slice(0, 10) }
const UNDER = { client_id: "client-1", company_name: "Example Works" }
const HARBOR = { company_name: "Harbor Trust" }
const RECORDS: Record<string, Record<string, unknown>> = {
  // An account everyone sees. The intern created it, so its amounts are theirs and the founder's.
  "client-1": {
    name: "Dana Example", company_name: "Example Works", email: "dana@example.test", status: "active", is_opportunity: false, source: "instagram", created_by: "intern@example.test", assigned_to: "Invented creator",
    monthly_retainer: ACCOUNT.retainer, lifetime_value: ACCOUNT.lifetime,
  },
  // An account with no creator on record: its amounts are the founder's, whoever it is assigned to.
  "client-2": { name: "Lee Example", company_name: "Sample Museum", email: "lee@example.test", status: "active", is_opportunity: false, source: "instagram", assigned_to: "Invented assignee", monthly_retainer: SECOND_ACCOUNT.retainer },
  "deal-open": {
    ...DEAL, ...UNDER, title: "Spring film", ref: "OPP-1001", disposition: "proposal", created_by: "creator@example.test", assigned_to: "Invented assignee", assigned_to_key: "assignee@example.test",
    pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime,
  },
  // The same creator, stored with other spacing and capitals. Assigned by name alone, before the address was kept.
  "deal-second": { ...DEAL, ...UNDER, title: "Summer film", ref: "OPP-1002", disposition: "discovery", created_by: " CREATOR@Example.test ", assigned_to: "Invented full", pitch_value: SECOND.pitch },
  "deal-won": {
    ...DEAL, ...UNDER, title: "Autumn film", ref: "OPP-1003", disposition: "closed_won", created_by: "full@example.test", assigned_to: "Invented assignee", assigned_to_key: " Assignee@example.test",
    pitch_value: WON.pitch, monthly_retainer: WON.retainer, lifetime_value: WON.lifetime,
  },
  // No creator, and an assignee by name alone. Its amounts are under the names an old import used, which
  // normalizeClientData still reads.
  "deal-older": {
    ...DEAL, ...HARBOR, title: "Museum film", ref: "OPP-1004", disposition: "discovery", assigned_to: "Invented creator",
    deal_value: OLDER.pitch, "Monthly Retainer": OLDER.retainer, ltv: OLDER.lifetime,
  },
  // Names where addresses belong. Names are edited and shared, so they match nobody.
  "deal-named": { ...DEAL, ...HARBOR, title: "Harbor film", ref: "OPP-1005", disposition: "discovery", created_by: "Invented creator", assigned_to: "Invented assignee", assigned_to_key: "Invented assignee", pitch_value: NAMED.pitch },
  // The founder's own. A session under his address without a verified email does not open it.
  "deal-founders": { ...DEAL, ...HARBOR, title: "Winter film", ref: "OPP-1006", disposition: "proposal", created_by: "founder@example.test", assigned_to: "Invented super", pitch_value: FOUNDERS.pitch },
}
const AMOUNTS: Record<string, { pitch: number; retainer: number; lifetime: number }> = {
  "client-1": ACCOUNT, "client-2": SECOND_ACCOUNT, "deal-open": OPEN, "deal-second": SECOND, "deal-won": WON, "deal-older": OLDER, "deal-named": NAMED, "deal-founders": FOUNDERS,
}
const DEALS = Object.keys(RECORDS).filter((id) => id.startsWith("deal-"))
const ACCOUNTS = Object.keys(RECORDS).filter((id) => id.startsWith("client-"))
/** The deals each person may see, and the accounts whose amounts they may. Everyone not named: none. */
const THEIRS = new Map<User, string[]>([[FOUNDER, DEALS], [CREATOR, ["deal-open", "deal-second"]], [ASSIGNEE, ["deal-open", "deal-won"]], [FULL, ["deal-won"]]])
const THEIR_ACCOUNTS = new Map<User, string[]>([[FOUNDER, ACCOUNTS], [INTERN, ["client-1"]]])
const dealsOf = (who: User, among: string[] = DEALS) => among.filter((id) => THEIRS.get(who)?.includes(id))
const notTheirs = (who: User) => DEALS.filter((id) => !THEIRS.get(who)?.includes(id))

let db: MemoryFirestore
const stored = (id: string) => db.all("crm_clients").get(id) as Record<string, unknown>
const crm = () => load("../firestore-crm") as typeof import("../firestore-crm")
beforeEach(() => {
  db = world.reset()
  for (const [id, record] of Object.entries(RECORDS)) db.docs.set(`crm_clients/${id}`, { ...record, created_at: AT, updated_at: AT })
  ROSTER.forEach((member, i) => db.docs.set(`crm_team_members/member-${i}`, member))
  crm().invalidateCache()
  viewer = null
  wonEvents.length = 0
  sent.length = 0
})

// ── Outside services, replaced ────────────────────────────────────────────────────────────────────────────────────

const wonEvents: { value: number }[] = []
const sent: { to: string; subject: string; html: string; text: string }[] = []
mockModule("../ga4-events", { trackOpportunityWon: async (e: { value: number }) => void wonEvents.push(e), trackLeadConverted: async () => {} })
mockModule("../resend", { getResend: () => ({ emails: { send: async (m: (typeof sent)[number]) => (sent.push(m), { data: { id: "email-1" }, error: null }) } }), DEFAULT_FROM: "434 <x@example.test>", assertVerifiedSender: () => {} })
mockModule("../search-console", {})
mockModule("../crux", {})
mockModule("../analytics-config", { validateAnalyticsConfig: () => true, getConfigurationStatus: () => ({ configured: true, missingVariables: [], hasServiceAccountKey: true, configuredProperties: ["1"] }) })
mockModule("../google-analytics", {
  getAvailableProperties: () => [{ id: "1", name: "Example" }],
  getTopEvents: async () => ({ propertyId: "1", totalEvents: 5, totalConversions: 0, data: [{ eventName: "sign_up", eventCount: 4 }, { eventName: "opportunity_won", eventCount: 1, totalRevenue: WON.pitch }] }),
  getConversionsData: async () => ({ propertyId: "1", totalConversions: 5, totalRevenue: WON.pitch, data: [{ eventName: "sign_up", conversions: 4, totalRevenue: 0 }, { eventName: "opportunity_won", conversions: 1, totalRevenue: WON.pitch }] }),
})

// ── Searching an answer ───────────────────────────────────────────────────────────────────────────────────────────

const sorted = (...n: number[]) => [...new Set(n)].filter((x) => x > 0).sort((a, b) => a - b)
/** Every figure an answer could hold: each record's amounts, and the sum of any two or more deals' pitch values. */
const PITCHES = Object.values(AMOUNTS).map((a) => a.pitch).filter((n) => n > 0)
const SUMS = Array.from({ length: 2 ** PITCHES.length - 1 }, (_, i) => PITCHES.filter((__, bit) => ((i + 1) >> bit) & 1).reduce((sum, n) => sum + n, 0))
const FIGURES = sorted(...Object.values(AMOUNTS).flatMap((a) => Object.values(a)), ...SUMS)
/** The figures in a raw answer, grouped or not, whatever field or sentence they are in. */
const figuresIn = (raw: string) => FIGURES.filter((f) => [String(f), f.toLocaleString("en-US")].some((n) => new RegExp(`(?<![\\d,.])${n}(?!\\d)`).test(raw)))
/** The deals a raw answer gives away: by id, title or reference. */
const dealsIn = (raw: string) => DEALS.filter((id) => [id, RECORDS[id].title, RECORDS[id].ref].some((trace) => raw.includes(String(trace))))
/** The accounts a raw answer gives any amount field of, zero included. */
function accountsWithAmounts(raw: string): string[] {
  const ids = new Set<string>()
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk)
    if (!v || typeof v !== "object") return
    const { id } = v as { id?: unknown }
    if (typeof id === "string" && ACCOUNTS.includes(id) && Object.keys(v).some((k) => ["pitch_value", "monthly_retainer", "lifetime_value", "value"].includes(k))) ids.add(id)
    Object.values(v).forEach(walk)
  }
  walk(JSON.parse(raw))
  return [...ids]
}

type Handler = (r: NextRequest, ctx?: unknown) => Promise<Response>
type Answer = { status: number; raw: string }
const handler = (path: string, method: string) => (load(`../../app/api/${path}/route`) as Record<string, Handler>)[method]
async function call(method: string, path: string, opts: { query?: string; params?: Record<string, string>; body?: unknown } = {}): Promise<Answer> {
  const request = new NextRequest(`https://example.test/api/${path}${opts.query ?? ""}`, { method, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) })
  const res = await handler(path, method)(request, { params: Promise.resolve(opts.params ?? {}) })
  return { status: res.status, raw: await res.text() }
}
const get = (path: string, query = "", params?: Record<string, string>) => call("GET", path, { query, params })
const put = (body: Record<string, unknown>) => call("PUT", "admin/crm/clients", { body })
const post = (body: Record<string, unknown>) => call("POST", "admin/crm/clients", { body })
const remove = (id: string) => call("DELETE", "admin/crm/clients", { query: `?id=${id}` })
const as = <T,>(who: User, run: () => Promise<T>): Promise<T> => ((viewer = who), run())
/** The deals this person's own list holds now, read past the cache. */
const listOf = (who: User) => as(who, async () => dealsIn((await get("admin/crm/clients", "?fresh=1")).raw))
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { log, error, warn } = console
  Object.assign(console, { log: () => {}, error: () => {}, warn: () => {} })
  try {
    return await run()
  } finally {
    Object.assign(console, { log, error, warn })
  }
}

// ── Every route, as everyone ──────────────────────────────────────────────────────────────────────────────────────

/**
 * `always`: text in every person's answer, so "no deals" is never a failed one. `deals`: the deals the founder's answer
 * names. `amounts`: which of their amounts it carries. `accounts`: the accounts it carries with theirs. `totals`: the sums
 * it makes, each over the deals named. `founder`: a figure only his answer holds. Each person must get exactly the part
 * made from what is theirs.
 */
interface Case { name: string; call: () => Promise<Answer>; always?: string[]; deals: string[]; amounts?: "all" | "pitch"; accounts?: string[]; totals?: string[][]; founder?: number[] }
const OPEN_DEALS = DEALS.filter((id) => id !== "deal-won")
const COLUMNS = [["deal-second", "deal-older", "deal-named"], ["deal-open", "deal-founders"], ["deal-won"]]
const CHILDREN = ["deal-open", "deal-second", "deal-won"]
const range = `?startDate=${daysFromNow(-30).slice(0, 10)}&endDate=${daysFromNow(1).slice(0, 10)}`
const CASES: Case[] = [
  { name: "clients: the list", call: () => get("admin/crm/clients"), always: ["Example Works", "Sample Museum"], deals: DEALS, amounts: "all", accounts: ACCOUNTS },
  { name: "clients: the list, past the cache", call: () => get("admin/crm/clients", "?fresh=1"), always: ["Example Works", "Sample Museum"], deals: DEALS, amounts: "all", accounts: ACCOUNTS },
  { name: "clients: by status", call: () => get("admin/crm/clients", "?status=prospect"), deals: DEALS, amounts: "all" },
  { name: "clients: an account by id", call: () => get("admin/crm/clients", "?id=client-1"), always: ["Example Works"], deals: [], accounts: ["client-1"] },
  { name: "opportunities: the list", call: () => get("admin/crm/opportunities"), deals: DEALS, amounts: "pitch" },
  { name: "opportunities: by stage", call: () => get("admin/crm/opportunities", "?stage=closed_won"), deals: ["deal-won"], amounts: "pitch" },
  { name: "opportunities: by client", call: () => get("admin/crm/opportunities", "?client_id=client-1"), deals: CHILDREN, amounts: "pitch" },
  { name: "opportunities: the pipeline", call: () => get("admin/crm/opportunities", "?view=pipeline"), always: ["Closed Won"], deals: DEALS, amounts: "pitch", totals: COLUMNS },
  { name: "the dashboard", call: () => get("admin/crm"), always: ["Example Works", "recentActivity"], deals: DEALS, amounts: "all", accounts: ACCOUNTS, totals: [...COLUMNS, OPEN_DEALS] },
  { name: "the client 360", call: () => get("admin/crm/clients/[id]/360", "", { id: "client-1" }), always: ["Example Works", "opportunitiesWon"], deals: CHILDREN, amounts: "pitch", accounts: ["client-1"], totals: [["deal-open", "deal-second"], ["deal-won"]] },
  { name: "the follow-up queue", call: () => get("admin/followups"), always: ["items"], deals: OPEN_DEALS },
  { name: "leads from Instagram", call: () => get("admin/instagram/attributed-leads", range), always: ["Dana Example"], deals: DEALS },
  { name: "analytics: events", call: () => get("analytics", "?endpoint=events"), always: ["sign_up"], deals: [], founder: [WON.pitch] },
  { name: "analytics: conversions", call: () => get("analytics", "?endpoint=conversions"), always: ["sign_up"], deals: [], founder: [WON.pitch] },
  // Counts alone, over everyone's deals, for whoever may open the page: left as it is (reported with TSK-179).
  { name: "the funnel KPIs", call: () => get("admin/kpis/funnel"), always: ["kpis"], deals: [] },
]

/** Exactly the figures this person may see in a case's answer. */
function expectedFigures(c: Case, who: User): number[] {
  return sorted(
    ...dealsOf(who, c.deals).flatMap((id) => (c.amounts === "all" ? Object.values(AMOUNTS[id]) : c.amounts === "pitch" ? [AMOUNTS[id].pitch] : [])),
    ...(c.accounts ?? []).filter((id) => THEIR_ACCOUNTS.get(who)?.includes(id)).flatMap((id) => Object.values(AMOUNTS[id])),
    ...(c.totals ?? []).map((ids) => dealsOf(who, ids).reduce((sum, id) => sum + AMOUNTS[id].pitch, 0)),
    ...(who === FOUNDER ? c.founder ?? [] : []),
  )
}

for (const c of CASES) {
  test(`${c.name}: each person's own deals whole, the founder's every one, and no trace of any other`, () => quietly(async () => {
    // The founder last: straight after the others, so from the list cache they read, his answer is whole.
    for (const [who, session] of Object.entries(EVERYONE)) {
      const { status, raw } = await as(session, c.call)
      assert.equal(status, 200, `${who}: ${raw.slice(0, 200)}`)
      for (const text of c.always ?? []) assert.ok(raw.includes(text), `${who} still gets ${text}`)
      assert.deepEqual(dealsIn(raw), dealsOf(session, c.deals), who)
      assert.deepEqual(figuresIn(raw), expectedFigures(c, session), who)
      assert.deepEqual(accountsWithAmounts(raw).filter((id) => !THEIR_ACCOUNTS.get(session)?.includes(id)), [], `${who}: not even a zero in the place of an account's amount`)
      if (session !== FOUNDER) {
        assert.ok(!raw.includes("Harbor Trust"), `${who}: nor the company only other people's deals name`)
        assert.ok(!raw.includes("opportunity_won"), `${who}: nor the event that counts wins`)
      }
    }
    viewer = null
    assert.ok([401, 403].includes((await c.call()).status), "nobody signed in")
  }))
}

test("a deal that is not theirs answers by id exactly as one that does not exist, on every route that takes one", () => quietly(async () => {
  const byId: Record<string, (id: string) => Promise<Answer>> = {
    "clients GET": (id) => get("admin/crm/clients", `?id=${id}`),
    "clients PUT": (id) => put({ id, title: "Changed", pitch_value: 1, assigned_to: viewer!.name, is_opportunity: false }),
    "clients DELETE": remove,
    "opportunities GET": (id) => get("admin/crm/opportunities", `?id=${id}`),
    "the client 360": (id) => get("admin/crm/clients/[id]/360", "", { id }),
  }
  const before = structuredClone([...db.all("crm_clients")])
  for (const [route, read] of Object.entries(byId)) {
    for (const [who, session] of Object.entries(OTHERS)) {
      viewer = session
      const missing = await read("no-such-deal")
      assert.equal(missing.status, 404, `${route}, ${who}: ${missing.raw}`)
      for (const id of notTheirs(session)) assert.deepEqual(await read(id), missing, `${route}, ${who}, ${id}`)
      if (!route.endsWith("GET") && route !== "the client 360") continue
      for (const id of dealsOf(session)) {
        const { status, raw } = await read(id)
        assert.deepEqual([status, dealsIn(raw)], [200, [id]], `${route}, ${who}`)
        assert.ok(figuresIn(raw).includes(AMOUNTS[id].pitch), `${route}, ${who}: whole`)
      }
    }
  }
  assert.deepEqual([...db.all("crm_clients")], before, "nothing was written or deleted")
  for (const id of DEALS) assert.deepEqual(dealsIn((await as(FOUNDER, () => get("admin/crm/clients", `?id=${id}`))).raw), [id])
}))

test("the counts are made from the same deals: the dashboard, the board and the client 360", () => quietly(async () => {
  type Column = { stage: string; opportunities: unknown[]; totalValue: number }
  type Dashboard = { amounts_scope: string; stats: Record<string, number>; counts: Record<string, number>; pipeline: Column[]; recentActivity: { type: string }[] }
  type View = { data: { amounts_scope: string; summary: Record<string, number>; opportunities: unknown[]; timeline: { kind: string }[] } }
  const stages = [["discovery", COLUMNS[0]], ["proposal", COLUMNS[1]], ["closed_won", COLUMNS[2]]] as const
  const sum = (ids: string[]) => ids.reduce((total, id) => total + AMOUNTS[id].pitch, 0)
  for (const [who, session] of Object.entries(EVERYONE)) {
    const [open, won] = [dealsOf(session, OPEN_DEALS), dealsOf(session, ["deal-won"])]
    const scope = session === FOUNDER ? "all" : "own"
    const dashboard = JSON.parse((await as(session, () => get("admin/crm"))).raw) as Dashboard
    const board = JSON.parse((await get("admin/crm/opportunities", "?view=pipeline")).raw) as Dashboard
    assert.deepEqual([dashboard.amounts_scope, board.amounts_scope], [scope, scope], who)
    const { totalClients, totalOpportunities, pipelineValue, closedWonCount, closedWonValue, conversionRate } = dashboard.stats
    assert.deepEqual(
      { totalClients, totalOpportunities, pipelineValue, closedWonCount, closedWonValue, conversionRate },
      { totalClients: ACCOUNTS.length + open.length + won.length, totalOpportunities: open.length + won.length, pipelineValue: sum(open), closedWonCount: won.length, closedWonValue: sum(won), conversionRate: won.length ? 100 : 0 },
      who,
    )
    assert.deepEqual([dashboard.counts.clients, dashboard.counts.opportunities], [totalClients, totalOpportunities], who)
    for (const { pipeline } of [dashboard, board]) {
      for (const [stage, ids] of stages) {
        const column = pipeline.find((p) => p.stage === stage)!
        assert.deepEqual([column.opportunities.length, column.totalValue], [dealsOf(session, ids).length, sum(dealsOf(session, ids))], `${who}, ${stage}`)
      }
    }
    if (session !== FOUNDER) assert.equal(dashboard.recentActivity.filter((a) => a.type === "opportunity").length, open.length + won.length, who)

    const { data } = JSON.parse((await get("admin/crm/clients/[id]/360", "", { id: "client-1" })).raw) as View
    const [mine, mineWon] = [dealsOf(session, ["deal-open", "deal-second"]), dealsOf(session, ["deal-won"])]
    assert.equal(data.amounts_scope, scope)
    assert.deepEqual(
      [data.summary.opportunitiesOpen, data.summary.opportunitiesWon, data.summary.pipelineValue, data.summary.wonValue, data.opportunities.length],
      [mine.length, mineWon.length, sum(mine), sum(mineWon), mine.length + mineWon.length],
      who,
    )
    assert.equal(data.timeline.filter((t) => t.kind === "opportunity_created").length, mine.length + mineWon.length, `${who}: the timeline`)
  }
}))

test("the clients answer says whose deals it carries, so a page can label a total", () => quietly(async () => {
  for (const q of ["", "?id=client-1", "?status=prospect"]) {
    for (const session of Object.values(EVERYONE)) {
      assert.equal(JSON.parse((await as(session, () => get("admin/crm/clients", q))).raw).amounts_scope, session === FOUNDER ? "all" : "own", q)
    }
  }
}))

test("with no founder configured nobody is shown a deal, creators and assignees included, nor an account's amounts", () => quietly(async () => {
  const configured = process.env.ADMIN_FOUNDER_EMAIL
  try {
    for (const value of [undefined, "", "not-an-address"]) {
      if (value === undefined) delete process.env.ADMIN_FOUNDER_EMAIL
      else process.env.ADMIN_FOUNDER_EMAIL = value
      for (const session of [FOUNDER, CREATOR, ASSIGNEE, INTERN]) {
        for (const c of CASES) {
          const { raw } = await as(session, c.call)
          assert.deepEqual([dealsIn(raw), figuresIn(raw)], [[], []], `${c.name}, setting ${value}`)
        }
      }
    }
  } finally {
    process.env.ADMIN_FOUNDER_EMAIL = configured
  }
}))

test("the brand goals are the founder's alone, to read and to set", () => quietly(async () => {
  const set = () => call("PATCH", "admin/crm/brand-goals", { body: { brand: "434 Media", annualGoal: 1000 } }) // canon: invented figure
  const before = structuredClone([...db.docs])
  for (const [who, session] of Object.entries(OTHERS)) {
    for (const answer of [await as(session, () => get("admin/crm/brand-goals")), await set()]) {
      assert.equal(answer.status, 403, who)
      assert.ok(!answer.raw.includes("annualGoal"), who)
    }
  }
  assert.deepEqual([...db.docs], before, "nothing was set")
  viewer = null
  assert.equal((await get("admin/crm/brand-goals")).status, 401)
  assert.equal((await as(FOUNDER, set)).status, 200)
  const { goals } = JSON.parse((await get("admin/crm/brand-goals")).raw) as { goals: { brand: string; annualGoal: number }[] }
  assert.equal(goals.find((g) => g.brand === "434 Media")?.annualGoal, 1000)
}))

// ── Writes ────────────────────────────────────────────────────────────────────────────────────────────────────────

const AMOUNTS_STORED = ["pitch_value", "monthly_retainer", "lifetime_value", "deal_value", "retainer", "Monthly Retainer", "ltv", "Lifetime Value"]
const amountsOf = (id: string) => Object.fromEntries(Object.entries(stored(id)).filter(([k]) => AMOUNTS_STORED.some((n) => k === n || k.startsWith(`${n}.`))))
const ownersOf = (id: string) => ({ created_by: stored(id).created_by, assigned_to: stored(id).assigned_to, assigned_to_key: stored(id).assigned_to_key })
const newId = (answer: Answer) => (JSON.parse(answer.raw) as { client: { id: string } }).client.id

test("the creator and the assignee each change a deal's text, amounts and stage, and are sent it back whole", () => quietly(async () => {
  for (const session of [CREATOR, ASSIGNEE, FOUNDER]) {
    const priced = await as(session, () => put({ id: "deal-open", title: `Priced by ${session.name}`, pitch_value: NAMED.pitch, monthly_retainer: OLDER.retainer }))
    assert.equal(priced.status, 200, priced.raw)
    assert.deepEqual(amountsOf("deal-open"), { pitch_value: NAMED.pitch, monthly_retainer: OLDER.retainer, lifetime_value: OPEN.lifetime })
    assert.deepEqual(figuresIn(priced.raw), sorted(NAMED.pitch, OLDER.retainer, OPEN.lifetime))
    // As the page does: the whole form, its owner and its deal flag sent as they were.
    const moved = await put({ id: "deal-open", disposition: "discovery", is_opportunity: true, assigned_to: "Invented assignee", pitch_value: OPEN.pitch })
    assert.equal(moved.status, 200, moved.raw)
    assert.deepEqual([stored("deal-open").disposition, stored("deal-open").pitch_value], ["discovery", OPEN.pitch])
    assert.deepEqual(ownersOf("deal-open"), { created_by: "creator@example.test", assigned_to: "Invented assignee", assigned_to_key: "assignee@example.test" })
  }
}))

test("an assignee may not hand a deal on, delete it or make it an account; its creator and the founder may", () => quietly(async () => {
  const before = structuredClone(stored("deal-open"))
  for (const change of [{ assigned_to: "Invented intern" }, { assigned_to: "" }, { assigned_to: "Unassigned" }, { is_opportunity: false }]) {
    const { status, raw } = await as(ASSIGNEE, () => put({ id: "deal-open", title: "Changed", ...change }))
    assert.equal(status, 403, `${JSON.stringify(change)}: ${raw}`)
  }
  assert.equal((await remove("deal-open")).status, 403)
  assert.deepEqual(stored("deal-open"), before, "a refused save writes nothing, the rest of the form included")
  for (const session of [CREATOR, FOUNDER]) {
    assert.equal((await as(session, () => put({ id: "deal-open", assigned_to: "Invented intern" }))).status, 200)
    assert.equal((await put({ id: "deal-open", assigned_to: "Invented assignee" })).status, 200)
  }
  assert.equal((await as(CREATOR, () => remove("deal-open"))).status, 200)
  assert.equal(stored("deal-open"), undefined)
}))

test("handing a deal on shows it to the new assignee and ends the old one's view, and it stays its creator's", () => quietly(async () => {
  assert.deepEqual([await listOf(ASSIGNEE), await listOf(INTERN)], [["deal-open", "deal-won"], []])
  await as(CREATOR, () => put({ id: "deal-open", assigned_to: "invented  INTERN" }))
  assert.equal(ownersOf("deal-open").assigned_to_key, "intern@example.test")
  assert.deepEqual([await listOf(ASSIGNEE), await listOf(INTERN), await listOf(CREATOR)], [["deal-won"], ["deal-open"], ["deal-open", "deal-second"]])
  assert.equal((await as(ASSIGNEE, () => get("admin/crm/clients", "?id=deal-open"))).status, 404)
  // Nobody by that name, two people by it, or someone who has left: the last assignee's view ends and nobody's begins.
  for (const name of ["Unassigned", "Invented twin", "Invented gone", "Invented nobody", "intern@example.test", ""]) {
    await as(CREATOR, () => put({ id: "deal-open", assigned_to: "Invented intern" }))
    assert.deepEqual(await listOf(INTERN), ["deal-open"])
    assert.equal((await as(CREATOR, () => put({ id: "deal-open", assigned_to: name }))).status, 200, name)
    assert.ok(!("assigned_to_key" in stored("deal-open")), `"${name}" leaves no address`)
    for (const session of [INTERN, ASSIGNEE, person("twin.one", "crm_only"), person("twin.two", "crm_only"), person("gone", "crm_only")]) assert.ok(!(await listOf(session)).includes("deal-open"), `${session.email}, "${name}"`)
  }
}))

test("a stored deal assigned by name alone stays hidden from that person until somebody assigns it again", () => quietly(async () => {
  assert.equal(RECORDS["deal-second"].assigned_to, FULL.name)
  // Saves that leave the assignee as it is, by the founder and by the creator, with the name typed the same or not.
  for (const session of [FOUNDER, CREATOR]) {
    for (const same of [{}, { assigned_to: "Invented full" }, { assigned_to: " invented FULL " }]) {
      assert.equal((await as(session, () => put({ id: "deal-second", title: "Summer film", is_opportunity: true, ...same }))).status, 200)
      assert.deepEqual([stored("deal-second").assigned_to, "assigned_to_key" in stored("deal-second")], ["Invented full", false])
    }
  }
  assert.ok(!(await listOf(FULL)).includes("deal-second"))
  await as(FOUNDER, () => put({ id: "deal-second", assigned_to: "Unassigned" }))
  await put({ id: "deal-second", assigned_to: "Invented full" })
  assert.equal(stored("deal-second").assigned_to_key, "full@example.test")
  assert.ok((await listOf(FULL)).includes("deal-second"))
}))

test("renaming yourself to match an assignee shows you nothing, and spoils the name for a later assignment", () => quietly(async () => {
  const rename = (name: string) => call("PATCH", "admin/profile", { body: { name } })
  for (const name of ["Invented assignee", "Invented full", "Invented creator"]) {
    viewer = { ...INTERN }
    assert.equal((await rename(name)).status, 200)
    assert.equal(viewer!.name, name, "the new name is on the session and on the roster")
    assert.ok([...db.all("crm_team_members").values()].some((m) => m.name === name && m.email === INTERN.email))
    const { raw } = await get("admin/crm/clients", "?fresh=1")
    assert.deepEqual(dealsIn(raw), [], name)
  }
  await as(INTERN, () => rename("Invented assignee"))
  await as(CREATOR, () => put({ id: "deal-second", assigned_to: "Invented assignee" }))
  assert.ok(!("assigned_to_key" in stored("deal-second")), "two people by that name now, so neither is given it")
  assert.deepEqual([await listOf(INTERN), await listOf(ASSIGNEE)], [[], ["deal-open", "deal-won"]])
}))

test("no request sets or changes either owner's address, not even the founder's", () => quietly(async () => {
  for (const [who, session] of Object.entries(EVERYONE)) {
    const mine = session.email
    const claims: Record<string, unknown>[] = [
      ...["created_by", "assigned_to_key"].flatMap((field) => [{ [field]: mine }, { [field]: null }, { [field]: "" }, { [`${field}.x`]: mine }, { [field]: { x: mine } }]),
      { "assigned_to.x": session.name }, { "is_opportunity.x": false },
    ]
    for (const claim of claims) {
      const label = `${who}: ${JSON.stringify(claim)}`
      viewer = session
      for (const id of DEALS) {
        const before = ownersOf(id)
        const { status } = await put({ id, notes: "Claimed", ...claim })
        assert.equal(status, dealsOf(session).includes(id) ? 200 : 404, `${label} on ${id}`)
        assert.deepEqual(ownersOf(id), before, `${label} on ${id}`)
        assert.ok(!Object.keys(stored(id)).some((k) => k.includes(".")), `${label} on ${id}`)
      }
      const made = stored(newId(await post({ name: "Dana Example", is_opportunity: true, assigned_to: "Invented full", ...claim })))
      assert.deepEqual([made.created_by, made.assigned_to_key], [session.email, "full@example.test"], `${label}: a new deal carries the store's own`)
      assert.ok(!Object.keys(made).some((k) => k.includes(".")), label)
    }
    // An account keeps its creator, and is given no assignee's address: anyone may type its assignee.
    const account = stored(newId(await post({ name: "Dana Example", created_by: "someone.else@example.test", assigned_to: "Invented full", assigned_to_key: mine })))
    assert.deepEqual([account.created_by, "assigned_to_key" in account], [session.email, false], who)
  }
  // The store itself refuses them, whichever route or script calls it.
  const { createClient, updateClient } = crm()
  const made = await createClient({ name: "Dana Example", status: "prospect", is_opportunity: true, created_by: CREATOR.email, assigned_to_key: CREATOR.email, "created_by.x": CREATOR.email } as never, null)
  await updateClient(made.id, { title: "Claimed", created_by: CREATOR.email, assigned_to_key: CREATOR.email } as never)
  assert.ok(!Object.keys(stored(made.id)).some((k) => k.startsWith("created_by") || k.startsWith("assigned_to_key")), "no session, no creator; no name, no assignee")
}))

test("whoever creates a deal is its creator, whoever they name is its assignee, and it is there for no one else", () => quietly(async () => {
  for (const [who, session] of Object.entries(OTHERS)) {
    const made = await as(session, () => post({ name: "Dana Example", title: `New by ${who}`, is_opportunity: true, disposition: "discovery", assigned_to: "Invented assignee", pitch_value: OPEN.pitch, monthly_retainer: OPEN.retainer, lifetime_value: OPEN.lifetime }))
    assert.equal(made.status, 201, who)
    const id = newId(made)
    assert.deepEqual(ownersOf(id), { created_by: session.email, assigned_to: "Invented assignee", assigned_to_key: "assignee@example.test" }, who)
    // Under the founder's address without a verified email the deal is his, and only his verified sign-in opens it.
    assert.deepEqual(figuresIn(made.raw), session === UNVERIFIED ? [] : sorted(...Object.values(OPEN)), `${who}: the answer`)
    for (const [other, reader] of Object.entries(EVERYONE)) {
      const { status } = await as(reader, () => get("admin/crm/clients", `?id=${id}`))
      assert.equal(status, reader === FOUNDER || reader === ASSIGNEE || (reader === session && session !== UNVERIFIED) ? 200 : 404, `${other} on the one by ${who}`)
    }
  }
}))

test("a new deal for a client in the CRM is stored linked to it, and shows on that client's page", () => quietly(async () => {
  for (const [who, session] of Object.entries(EVERYONE)) {
    const made = await as(session, () => post({ name: "Dana Example", company_name: "Example Works", title: `Linked by ${who}`, is_opportunity: true, client_id: "client-1" }))
    assert.equal(made.status, 201, `${who}: ${made.raw}`)
    assert.equal(stored(newId(made)).client_id, "client-1", `${who}: the link is stored`)
    if (session === UNVERIFIED) continue // Their own new deal is not theirs to read (above).
    assert.ok((await get("admin/crm/clients/[id]/360", "", { id: "client-1" })).raw.includes(`Linked by ${who}`), `${who}: on the client's page`)
  }
  // No link asked for, none stored; and a plain account is never given one.
  for (const body of [{ is_opportunity: true }, { is_opportunity: true, client_id: "" }, { is_opportunity: true, client_id: null }, { is_opportunity: false, client_id: "client-1" }]) {
    const made = await as(CREATOR, () => post({ name: "Dana Example", ...body }))
    assert.equal(made.status, 201, JSON.stringify(body))
    assert.ok(!("client_id" in stored(newId(made))), JSON.stringify(body))
  }
}))

test("a new deal is linked to a client record the person may see and nothing else, and a refusal says nothing about the rest", () => quietly(async () => {
  const before = structuredClone([...db.all("crm_clients")])
  for (const [who, session] of Object.entries(EVERYONE)) {
    const link = (client_id: unknown) => as(session, () => post({ name: "Dana Example", title: "Linked film", is_opportunity: true, client_id }))
    const missing = await link("no-such-client")
    assert.equal(missing.status, 404, `${who}: ${missing.raw}`)
    // Another deal is not a client, whoever's it is; its answer is the one an id nobody has gets.
    for (const id of [...DEALS, "client-1/x", "client-1/x/y", { id: "client-1" }, ["client-1"], 7, true]) assert.deepEqual(await link(id), missing, `${who}: ${JSON.stringify(id)}`)
  }
  assert.deepEqual([...db.all("crm_clients")], before, "no deal was stored")
}))

test("a stored deal moves to another client, or to none, for whoever may change it, and stays put when a save says nothing", () => quietly(async () => {
  const page = async (id: string) => (await get("admin/crm/clients/[id]/360", "", { id })).raw.includes("Spring film")
  for (const session of [FOUNDER, CREATOR, ASSIGNEE]) {
    viewer = session
    assert.equal((await put({ id: "deal-open", company_name: "Sample Museum", client_id: "client-2" })).status, 200)
    assert.deepEqual([stored("deal-open").client_id, await page("client-1"), await page("client-2")], ["client-2", false, true], session.name)
    for (const quiet of [{ title: "Spring film" }, { disposition: "proposal", is_opportunity: true }]) {
      assert.equal((await put({ id: "deal-open", ...quiet })).status, 200)
      assert.equal(stored("deal-open").client_id, "client-2", `${session.name}: ${JSON.stringify(quiet)}`)
    }
    for (const none of [null, ""]) {
      assert.equal((await put({ id: "deal-open", company_name: "Quiet Orchard", client_id: none })).status, 200)
      assert.ok(!("client_id" in stored("deal-open")), `${session.name}: ${JSON.stringify(none)} takes the link off`)
      assert.equal((await put({ id: "deal-open", company_name: "Example Works", client_id: "client-1" })).status, 200)
    }
  }
}))

test("a stored deal is linked to a client record and nothing else; a refused link saves nothing", () => quietly(async () => {
  const before = structuredClone([...db.all("crm_clients")])
  for (const session of [FOUNDER, CREATOR, ASSIGNEE]) {
    const link = (client_id: unknown) => as(session, () => put({ id: "deal-open", title: "Changed", company_name: "Changed", client_id }))
    const missing = await link("no-such-client")
    assert.deepEqual([missing.status, /Choose it again/.test(missing.raw)], [404, true], missing.raw)
    // Another deal is not a client, whoever's it is, and neither is the deal itself.
    for (const id of [...DEALS, "client-1/x", { id: "client-1" }, ["client-1"], 7, true]) assert.deepEqual(await link(id), missing, `${session.name}: ${JSON.stringify(id)}`)
  }
  assert.deepEqual([...db.all("crm_clients")], before)
  // A deal that is not theirs answers as one that is not there, whatever client is named.
  for (const client_id of ["client-1", "no-such-client"]) assert.match((await as(INTERN, () => put({ id: "deal-open", client_id }))).raw, /Client not found/)
}))

test("a deal whose client is gone still saves with the link it has, and an account is never given one", () => quietly(async () => {
  db.docs.delete("crm_clients/client-1")
  assert.equal((await as(CREATOR, () => put({ id: "deal-open", title: "Changed", client_id: "client-1" }))).status, 200)
  assert.deepEqual([stored("deal-open").title, stored("deal-open").client_id], ["Changed", "client-1"])
  assert.equal((await as(FOUNDER, () => put({ id: "client-2", notes: "Changed", client_id: "client-1" }))).status, 200)
  assert.deepEqual([stored("client-2").notes, "client_id" in stored("client-2")], ["Changed", false])
}))

test("an agent's own deal is there for the founder and its assignee, and for nobody who signs in under an agent's name", () => quietly(async () => {
  const AGENT = "agent:chief-of-staff"
  db.docs.set("crm_clients/deal-agent", { ...stored("deal-open"), title: "Agent film", created_by: AGENT })
  const posing = [AGENT, `${AGENT}@example.test`].map((email): User => ({ email, name: "Invented agent", role: "crm_super_admin", emailVerified: true }))
  posing.forEach(({ email, name }, i) => db.docs.set(`crm_team_members/posing-${i}`, { email, name: `${name} ${i}`, isActive: true }))
  const read = () => get("admin/crm/clients", "?id=deal-agent")
  for (const session of [FOUNDER, ASSIGNEE]) assert.equal((await as(session, read)).status, 200)
  for (const session of [CREATOR, SUPER, FULL, INTERN, UNVERIFIED, ...posing]) {
    assert.equal((await as(session, read)).status, 404, session.email)
    assert.ok(!(await get("admin/crm/clients", "?fresh=1")).raw.includes("Agent film"), session.email)
  }
  assert.equal((await as(ASSIGNEE, () => put({ id: "deal-agent", title: "Agent film", pitch_value: SECOND.pitch }))).status, 200)
  assert.equal((await put({ id: "deal-agent", assigned_to: "Invented intern" })).status, 403)
  for (const [i, session] of posing.entries()) {
    // A deal they create is not stored as an agent's, and one given to that name is given to nobody.
    const id = newId(await as(session, () => post({ name: "Dana Example", is_opportunity: true, assigned_to: `Invented agent ${i}`, created_by: AGENT, assigned_to_key: AGENT })))
    assert.ok(!("created_by" in stored(id)) && !("assigned_to_key" in stored(id)), session.email)
    assert.equal((await get("admin/crm/clients", `?id=${id}`)).status, 404)
  }
}))

test("a roster that cannot be read stops an assignment, rather than storing one its assignee could not open", () => quietly(async () => {
  const before = ownersOf("deal-open")
  const collection = db.collection.bind(db)
  db.collection = ((name: string) => {
    if (name === "crm_team_members") throw new Error("unavailable")
    return collection(name)
  }) as typeof db.collection
  assert.equal((await as(CREATOR, () => put({ id: "deal-open", assigned_to: "Invented intern" }))).status, 500)
  assert.deepEqual(ownersOf("deal-open"), before)
  assert.equal((await put({ id: "deal-open", title: "Spring film" })).status, 200, "a save that leaves the assignee alone needs no roster")
}))

test("converting a lead makes whoever converted it the deal's creator, and the lead's assignee its assignee", () => quietly(async () => {
  let n = 0
  for (const [who, session] of Object.entries(EVERYONE)) {
    const id = `lead-${++n}`
    db.docs.set(`leads/${id}`, { name: "Kim Example", company: "Kim Works", email: "kim@example.test", status: "engaged", source: "manual", assigned_to: "Invented assignee", created_by: "someone.else@example.test", created_at: AT, updated_at: AT })
    const answer = await as(session, () => call("POST", "admin/leads/[id]/convert", { params: { id }, body: { created_by: CREATOR.email, assigned_to_key: CREATOR.email } }))
    assert.equal(answer.status, 200, `${who}: ${answer.raw}`)
    const made = newId(answer)
    assert.deepEqual([stored(made).is_opportunity, ownersOf(made)], [true, { created_by: session.email, assigned_to: "Invented assignee", assigned_to_key: "assignee@example.test" }], who)
    assert.equal((await get("admin/crm/clients", `?id=${made}`)).status, session === UNVERIFIED ? 404 : 200, who)
    assert.equal((JSON.parse(answer.raw) as { client: { is_opportunity?: boolean } }).client.is_opportunity === undefined, session === UNVERIFIED, `${who}: the answer follows the rule too`)
    assert.equal((await as(INTERN, () => get("admin/crm/clients", `?id=${made}`))).status, session === INTERN ? 200 : 404, who)
  }
}))

test("an account saves for anyone, without its amounts; only the founder and its creator make it a deal", () => quietly(async () => {
  const forms: Record<string, unknown>[] = [{}, { pitch_value: 0, monthly_retainer: 0, lifetime_value: 0 }, { monthly_retainer: null, lifetime_value: "" }, { retainer: 1, "Monthly Retainer": 1, ltv: 1, "monthly_retainer.x": 1 }]
  for (const [who, session] of Object.entries(OTHERS)) {
    for (const id of ACCOUNTS.filter((a) => !THEIR_ACCOUNTS.get(session)?.includes(a))) {
      for (const amounts of forms) {
        const before = amountsOf(id)
        const { status, raw } = await as(session, () => put({ id, notes: who, is_opportunity: false, assigned_to: "Invented assignee", ...amounts }))
        assert.equal(status, 200, who)
        assert.deepEqual([stored(id).notes, stored(id).assigned_to, amountsOf(id)], [who, "Invented assignee", before], who)
        assert.ok(!("assigned_to_key" in stored(id)), "an account's assignee is a name and no more")
        assert.deepEqual([figuresIn(raw), accountsWithAmounts(raw)], [[], []], who)
      }
      // Making it a deal would hide it from everyone else and open its amounts to whoever did.
      assert.equal((await put({ id, is_opportunity: true, assigned_to: session.name })).status, 403, who)
      assert.equal(stored(id).is_opportunity, false)
    }
  }
  assert.equal((await as(INTERN, () => put({ id: "client-1", monthly_retainer: OPEN.retainer, is_opportunity: true, assigned_to: "Invented assignee" }))).status, 200)
  assert.deepEqual([stored("client-1").is_opportunity, stored("client-1").monthly_retainer], [true, OPEN.retainer])
  assert.ok(!("assigned_to_key" in stored("client-1")), "the name was on it already, typed by anyone: nothing is read from it")
  assert.equal((await as(ASSIGNEE, () => get("admin/crm/clients", "?id=client-1"))).status, 404)
}))

test("a win recorded by the assignee reports the stored amount to analytics, on the server only", () => quietly(async () => {
  assert.equal((await as(ASSIGNEE, () => put({ id: "deal-open", disposition: "closed_won" }))).status, 200)
  assert.deepEqual(wonEvents.map((e) => e.value), [OPEN.pitch])
}))

test("who deletes: a deal, the founder or its creator, whatever their role; an account, a full admin", () => quietly(async () => {
  assert.equal((await as(SUPER, () => remove("deal-second"))).status, 404, "a super admin does not see it")
  assert.equal((await as(FULL, () => remove("deal-won"))).status, 200)
  assert.equal((await as(CREATOR, () => remove("deal-second"))).status, 200)
  assert.equal((await as(FOUNDER, () => remove("deal-named"))).status, 200)
  for (const session of [CREATOR, ASSIGNEE, INTERN]) assert.equal((await as(session, () => remove("client-2"))).status, 403, "its creator included: an account is not a deal")
  assert.equal((await as(INTERN, () => remove("client-1"))).status, 403)
  assert.equal((await as(FULL, () => remove("client-2"))).status, 200)
  viewer = null
  assert.equal((await remove("deal-open")).status, 401)
  assert.deepEqual([...db.all("crm_clients").keys()].sort(), ["client-1", "deal-founders", "deal-older", "deal-open"])
}))

test("a delete is refused while records point at it, and the refusal counts only what the person may see", () => quietly(async () => {
  const refusal = async (who: User, id: string) => {
    const { status, raw } = await as(who, () => remove(id))
    assert.equal(status, 409, raw)
    assert.ok(stored(id))
    return (JSON.parse(raw) as { error: string }).error
  }
  db.docs.set("crm_meta/task_migration", { completed: true })
  crm().invalidateTaskMigrationFlag()
  try {
    assert.match(await refusal(FOUNDER, "client-1"), /while records still point at it: 3 opportunities\./)
    assert.match(await refusal(FULL, "client-1"), /while records still point at it: 1 opportunity, other records\./)
    assert.match(await refusal(SUPER, "client-1"), /while records still point at it: other records\./)
    db.docs.set("crm_tasks/task-1", { title: "Call Dana", status: "not_started", opportunity_id: "deal-open", assigned_to: "Invented creator", created_at: AT, updated_at: AT })
    assert.match(await refusal(CREATOR, "deal-open"), /1 task\./)
  } finally {
    crm().invalidateTaskMigrationFlag()
  }
}))

// ── The shared cache ──────────────────────────────────────────────────────────────────────────────────────────────

test("answering staff changes neither the cached records nor what the founder reads next", () => quietly(async () => {
  const { getClients } = crm()
  const before = structuredClone(await getClients())
  for (const session of Object.values(OTHERS)) for (const c of CASES) await as(session, c.call)
  assert.deepEqual(await getClients(), before)
  const { raw } = await as(FOUNDER, () => get("admin/crm/clients"))
  assert.deepEqual([dealsIn(raw), figuresIn(raw)], [DEALS, sorted(...Object.values(AMOUNTS).flatMap((a) => Object.values(a)))])
}))

// ── Stored and emailed copies ─────────────────────────────────────────────────────────────────────────────────────

const cron = async (job: string): Promise<Answer> => {
  const res = await handler(`cron/${job}`, "GET")(new NextRequest(`https://example.test/api/cron/${job}`, { headers: { authorization: "Bearer test-only" } }))
  return { status: res.status, raw: await res.text() }
}

test("the follow-up email carries a person's own deals, each to an address that may see it, and no amount", () => quietly(async () => {
  // The digest finds a person's address by name in `team_members`, so it is given a wrong one here: the intern, under the
  // assignee's name. What the deal says about its owner decides, not that list.
  const members = { "Invented assignee": ASSIGNEE.email, "Invented full": FULL.email, "Invented creator": CREATOR.email, "Invented super": SUPER.email }
  const put = (list: Record<string, string>) => Object.entries(list).forEach(([name, email], i) => db.docs.set(`team_members/m${i}`, { name, email, isActive: true }))
  put(members)
  db.docs.set("leads/lead-1", { name: "Kim Example", email: "kim@example.test", status: "contacted", assigned_to: "Invented full", next_followup_date: daysFromNow(-1).slice(0, 10), created_at: AT, updated_at: AT })
  await (load("../firestore-leads") as typeof import("../firestore-leads")).getLeads({ fresh: true })
  // A deal assigned to the founder reaches him at his own address.
  db.docs.set("crm_clients/deal-older", { ...stored("deal-older"), assigned_to: "Invented founder" })
  db.docs.set("team_members/founder", { name: "Invented founder", email: FOUNDER.email, isActive: true })
  const run = await cron("lead-followup-digest")
  assert.equal(run.status, 200, run.raw)
  const got = Object.fromEntries(sent.map((m) => [m.to, dealsIn(JSON.stringify(m))]))
  assert.deepEqual(got, { [ASSIGNEE.email]: ["deal-open"], [FULL.email]: [], [FOUNDER.email]: ["deal-older"] })
  assert.ok(sent.some((m) => m.to === FULL.email && m.html.includes("Kim Example")), "their leads still reach them")
  assert.deepEqual(figuresIn(JSON.stringify(sent)), [])
  assert.match(run.raw, /"dealsLeftOut":3/, "the run says how many it left out")

  sent.length = 0
  put({ ...members, "Invented assignee": INTERN.email })
  await cron("lead-followup-digest")
  assert.ok(!sent.some((m) => m.to === INTERN.email), "an address that is not the deal's gets nothing")
}))

test("the stale-deal email carries every deal to the founder, their own to anyone else, and no amount", () => quietly(async () => {
  const configured = process.env.STALE_OPP_ALERT_RECIPIENT
  try {
    for (const [to, deals] of [[FOUNDER.email, OPEN_DEALS], [CREATOR.email, ["deal-open", "deal-second"]], [ASSIGNEE.email, ["deal-open"]], ["team@example.test", []]] as const) {
      process.env.STALE_OPP_ALERT_RECIPIENT = to
      sent.length = 0
      const { status, raw } = await cron("stale-opportunity-alert")
      assert.equal(status, 200, raw)
      assert.deepEqual([sent.length, dealsIn(JSON.stringify(sent))], [deals.length ? 1 : 0, deals], to)
      assert.deepEqual(figuresIn(raw + JSON.stringify(sent)), [], to)
      for (const mail of sent) assert.doesNotMatch(`${mail.subject} ${mail.html} ${mail.text}`, /\$/)
    }
  } finally {
    process.env.STALE_OPP_ALERT_RECIPIENT = configured
  }
}))

test("the stored weekly digest and the run records name no deal and carry no amount", () => quietly(async () => {
  const { status, raw } = await cron("weekly-digest")
  assert.equal(status, 200, raw)
  const digests = JSON.stringify([...db.all("weekly_digests").values()])
  assert.ok(digests.includes("wonDealsThisWeek"))
  for (const copy of [raw, digests, JSON.stringify([...db.all("cron_runs").values()])]) assert.deepEqual([dealsIn(copy), figuresIn(copy)], [[], []])
}))

// ── Ask and the connector ─────────────────────────────────────────────────────────────────────────────────────────

test("Ask and the 434 connector find a person's own deals, without their amounts, and move the stage of no other", () => quietly(async () => {
  // The connector's find is the same reader (lib/connector-434/tools.ts; lib/ask/server.ts liveAskData).
  const { liveAskData, liveApply } = load("../ask/server") as typeof import("../ask/server")
  for (const [who, session] of Object.entries(EVERYONE)) {
    const data = liveAskData(session, { founder: session === FOUNDER } as never)
    const byWords = JSON.stringify(await data.find("film", ["opportunities"]))
    assert.deepEqual([dealsIn(byWords), figuresIn(byWords)], [dealsOf(session), []], who)
    for (const id of DEALS) {
      const mine = dealsOf(session).includes(id)
      const ref = String(RECORDS[id].ref)
      const found = await data.find(ref, ["opportunities"])
      assert.equal(JSON.stringify(found).includes(String(RECORDS[id].title)), mine, `${who}, ${ref}`)
      if (!mine) assert.deepEqual(found, await data.find("OPP-9999", ["opportunities"]), `${who}: as a reference nobody has`)
      assert.equal((await data.resolveRef(ref)) !== null, mine, `${who}, ${ref}`)
      assert.equal((await data.stageTarget("opportunity", id)) !== null, mine, `${who}, ${ref}`)
      const move = () => liveApply(session, { founder: session === FOUNDER } as never)("opportunity", id, "discovery")
      const before = structuredClone(stored(id))
      if (mine) {
        await move()
        assert.deepEqual([stored(id).disposition, amountsOf(id), ownersOf(id)], ["discovery", Object.fromEntries(Object.entries(before).filter(([k]) => k in amountsOf(id))), { created_by: before.created_by, assigned_to: before.assigned_to, assigned_to_key: before.assigned_to_key }], who)
      } else {
        await assert.rejects(move, /That record was not found/, `${who}, ${ref}`)
        assert.deepEqual(stored(id), before)
      }
    }
  }
}))

// ── A new reader cannot be forgotten ──────────────────────────────────────────────────────────────────────────────

/**
 * Files that read deals and do not ask whose they are, and why that is right. A new route, connector tool or Ask tool that
 * reads deals fails this test until it asks (lib/deal-owners.ts, lib/deal-amounts.ts) or is explained here.
 */
const NOT_BY_PERSON: Record<string, string> = {
  "app/api/admin/kpis/funnel/route.ts": "counts deals by stage for the Funnel page, names none: left as it is, reported with TSK-179",
  "app/api/cron/weekly-digest/route.ts": "stores counts, names none",
  "lib/connector-434/contacts-server.ts": "the founder's tools alone: how many deals are open for a contact",
}

test("every route, connector tool and Ask tool that reads deals asks whose they are, or is listed with its reason", () => {
  const root = join(__dirname, "..", "..")
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) return n === "__tests__" ? [] : walk(p)
      return /\.tsx?$/.test(n) ? [p] : []
    })
  const READS = /\b(getClients|getClientById|getClientsByStatus|getOpportunities|getOpportunityById|getOpportunitiesByStage|getOpportunitiesByClient|getOpportunityByRef|getPipelineView|getCustomer360|createClient|updateClient|convertLeadToClient)\s*\(/
  const ASKS = /\b(clientForViewer|clientsForViewer|dealsForViewer|pipelineForViewer|clientSaveFor|maySeeDeal)\s*\(|getCustomer360\(id, dealViewerOf\(session\)\)/
  const readers = ["app/api", "lib/connector-434", "lib/ask"].flatMap((d) => walk(join(root, d)))
    .map((p) => ({ path: relative(root, p).split(sep).join("/"), src: readFileSync(p, "utf8") }))
    .filter((f) => /firestore-crm|customer-360/.test(f.src) && READS.test(f.src))
  const unasked = readers.filter((f) => !ASKS.test(f.src)).map((f) => f.path)
  assert.deepEqual(unasked.sort(), Object.keys(NOT_BY_PERSON).sort())
  assert.ok(readers.length > unasked.length)
})

// ── The pages ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("the pages draw the deals they were sent, say a person's own totals are theirs, and draw the goals for the founder", () => {
  mockModule("next/navigation", { useSearchParams: () => new URLSearchParams("tab=brand-goals"), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/admin/opportunities" })
  const { amountsScope, clientsForViewer } = load("../deal-amounts") as typeof import("../deal-amounts")
  const { dealViewerOf } = load("../deal-owners") as typeof import("../deal-owners")
  const VIEWS = ["OpportunitiesKanbanView", "ArchivedOpportunitiesSection", "ClientsView", "DashboardView"] as const
  const markup = (name: string, props: object) =>
    renderToStaticMarkup(createElement((load(`../../components/crm/${name}`) as Record<string, never>)[name.split("/").pop()!], props as never)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
  // As the clients route answers: every record has a pitch value, 0 when none is stored. Nobody is filtered out by name.
  const records = Object.entries(RECORDS).map(([id, d]) => ({ id, contacts: [], web_links: [], docs: [], tags: [], created_at: AT, updated_at: AT, pitch_value: AMOUNTS[id].pitch, ...d, assigned_to: "" }))
  const pages = (session: User) => {
    const deals = dealViewerOf(session)
    const clients = clientsForViewer(records, deals)
    const archivedOpportunities = clients.filter((c) => c.id.startsWith("deal-")).map((c) => ({ ...c, is_archived: true, archived_at: AT }))
    const props = { clients, tasks: [], allDeals: amountsScope(deals) === "all", stats: null, pipeline: [], currentUser: null, searchQuery: "", archivedOpportunities, assigneeFilter: "all", sourceFilter: "all" }
    const drawn = Object.fromEntries(VIEWS.map((name) => [name, markup(name, props)])) as Record<(typeof VIEWS)[number], string>
    return { ...drawn, all: Object.values(drawn).join("\n") }
  }

  // No deal of their own: the accounts, and no figure, label or goal.
  const none = pages(SUPER)
  assert.ok(none.ClientsView.includes("Example Works"))
  assert.deepEqual(dealsIn(none.all), [])
  assert.doesNotMatch(none.all, /\$|NaN|undefined|Goals|[Yy]our deals/)

  // Two open deals of their own: whole, and every total and count says whose it is.
  const mine = pages(CREATOR)
  assert.deepEqual(dealsIn(mine.all), ["deal-open", "deal-second"])
  assert.match(mine.OpportunitiesKanbanView, /Your deals \$48\.1K/) // canon: invented figure
  assert.match(mine.OpportunitiesKanbanView, /Your deals \$21\.4K/) // canon: invented figure
  assert.match(mine.ClientsView, /Your deals: 2 · \$69,530/) // canon: invented figure
  assert.match(mine.ArchivedOpportunitiesSection, /Your deals: 2 archived/)
  assert.doesNotMatch(mine.all, /NaN|undefined|Goals/)
  assert.match(pages(FULL).ClientsView, /Your deals: 1 won/)

  const his = pages(FOUNDER)
  assert.match(his.OpportunitiesKanbanView, /Goals/)
  assert.match(his.DashboardView, /of goal won this year/)
  assert.match(his.OpportunitiesKanbanView, /\$131\.3K/, "a column's total over everyone's deals") // canon: invented figure
  assert.doesNotMatch(his.all, /[Yy]our deals/)

  // The settings page has the goals tab for the founder alone, also when the address asks for it.
  const settings = (founder: boolean) => markup("settings/SettingsShell", { currentUser: SUPER, founder })
  assert.match(settings(true), /Brand goals.*Brand sales goals/)
  assert.doesNotMatch(settings(false), /[Bb]rand/)
})

test("the deal form offers delete and the assignee to whoever may give the deal, and its amount to everyone it opens for", () => {
  mockModule("../../components/admin/DetailDrawer", { DetailDrawer: ({ children, footer }: { children: never; footer: never }) => createElement("form", null, children, footer) })
  mockModule("../../hooks/useTeamMembers", { useTeamMembers: () => ({ teamMembers: [], members: [], isLoading: false }) })
  const { OpportunityDetailDrawer } = load("../../components/crm/OpportunityDetailDrawer") as { OpportunityDetailDrawer: never }
  const formData = {
    company_name: "Example Works", existing_company_id: "deal-open", linked_company_id: null, contacts: [], title: "Spring film", status: "prospect", brand: "434 Media", pitch_value: "",
    next_followup_date: "", assigned_to: "Invented assignee", notes: "", source: "", is_opportunity: true, disposition: "proposal", doc: "", web_links: [], docs: [],
  }
  const form = (isEditing: boolean, mayGive: boolean) =>
    renderToStaticMarkup(createElement(OpportunityDetailDrawer, { open: true, isSaving: false, isEditing, mayGive, formData, existingClients: [], onFormChange() {}, onSave() {}, onClose() {}, onDelete() {}, onArchive() {} } as never))
  const [creators, assignees, fresh] = [form(true, true), form(true, false), form(false, false)]
  for (const html of [creators, assignees, fresh]) assert.match(html, /Pitch Value/)
  for (const html of [creators, fresh]) assert.match(html, /aria-label="Assigned to"/, "whoever creates a deal chooses its assignee")
  assert.doesNotMatch(assignees, /aria-label="Assigned to"/)
  assert.match(assignees, /Invented assignee/, "it says who, and does not offer a change")
  assert.match(creators, /Delete/)
  assert.doesNotMatch(assignees, /Delete/)
  assert.match(assignees, /Archive/)
})

test("choosing a company in the new-deal form links its client record, and nothing when the CRM knows it only from its deals", () => {
  mockModule("../../components/admin/DetailDrawer", { DetailDrawer: ({ children }: { children: never }) => createElement("form", null, children) })
  mockModule("../../hooks/useTeamMembers", { useTeamMembers: () => ({ teamMembers: [], members: [], isLoading: false }) })
  type Picker = { ariaLabel: string; options: { value: string; label: string }[]; onChange: (value: string, option: { value: string; label: string }) => void }
  let picker: Picker | undefined
  mockModule("../../components/crm/Combobox", { Combobox: (props: Picker) => ((picker = props.ariaLabel === "Client / company" ? props : picker), null) })
  delete load.cache[load.resolve("../../components/crm/OpportunityDetailDrawer")]
  const { OpportunityDetailDrawer } = load("../../components/crm/OpportunityDetailDrawer") as { OpportunityDetailDrawer: never }
  const formData = { company_name: "", existing_company_id: null, linked_company_id: null, contacts: [], brand: "", web_links: [], docs: [] }
  let sentForm: { company_name: string; linked_company_id: string | null } | undefined
  // The company's deals come first, as they may in the CRM's list.
  const existingClients = [...DEALS, ...ACCOUNTS].map((id) => ({ id, ...RECORDS[id] }))
  renderToStaticMarkup(createElement(OpportunityDetailDrawer, { open: true, isSaving: false, isEditing: false, formData, existingClients, onFormChange: (f: typeof sentForm) => (sentForm = f), onSave() {}, onClose() {} } as never))
  const choose = (label: string) => {
    const option = picker!.options.find((o) => o.label === label)!
    picker!.onChange(option.value, option)
    return [sentForm!.company_name, sentForm!.linked_company_id]
  }
  assert.deepEqual(picker!.options.map((o) => o.label), ["Example Works", "Harbor Trust", "Sample Museum"], "each company once")
  assert.deepEqual(choose("Example Works"), ["Example Works", "client-1"])
  assert.deepEqual(choose("Harbor Trust"), ["Harbor Trust", null])
})

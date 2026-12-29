/**
 * Opportunities page regressions (founder report, 2026-11-19).
 * Run: pnpm dlx tsx --test lib/__tests__/opportunity-save-navigation.test.ts
 *
 * 1. Setting a deal to Closed Lost and pressing Save changes "didn't persist":
 *    the drawer closed, the list reloaded while ?openOpportunity= was still in
 *    the URL, and the reopen effect put the drawer back up. The reload went
 *    through the 30s per-instance list cache, so the reopened drawer showed the
 *    pre-save stage. A failed save must say so and keep the drawer open.
 * 2. A "Due today & follow-ups" card linked to ?tab=pipeline only, where the
 *    owner filter (defaulting to the signed-in user) hid other owners' deals.
 * 3. Choosing another client on a stored deal changed the name and kept the link to the old client, and typing a new
 *    client name saved a second deal.
 */
import { after, afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { act, createElement, type ReactNode } from "react"
import type { Client, Toast } from "../../components/crm/types"
import type { OpportunityFormData } from "../../hooks/useClientHandlers"

const load = createRequire(__filename)
const { JSDOM } = load("jsdom")
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/admin/opportunities" })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = load("react-dom/client") as typeof import("react-dom/client")
const originalFetch = globalThis.fetch
const roots: ReturnType<typeof createRoot>[] = []
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const deal = (disposition: Client["disposition"]): Client => ({
  id: "deal-1",
  name: "Road to San Japan",
  company_name: "HEB",
  title: "Road to San Japan",
  email: "",
  phone: "",
  status: "prospect",
  brand: "MilCityUSA",
  assigned_to: "Someone Else",
  is_opportunity: true,
  disposition,
  doc: "75",
  contacts: [],
  web_links: [],
  docs: [],
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-11-18T00:00:00.000Z",
} as unknown as Client)

function mockModule(path: string, exports: unknown) {
  const filename = load.resolve(path)
  load.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule
}

// ---- The page, with visual children and the Next router replaced ----
let params = new URLSearchParams()
const replacements: string[] = []
const router = { replace: (url: string) => { replacements.push(url) }, push: (url: string) => { replacements.push(url) } }
let drawer!: { open: boolean; mayGive: boolean; formData: OpportunityFormData; onSave: () => Promise<unknown>; onClose: () => void; onFormChange: (f: OpportunityFormData) => void }
/** The real form, for the tests that choose a client in it. Its client field is replaced, so a test can choose. */
let form: ((props: never) => ReactNode) | null = null
let picker!: { options: { value: string; label: string }[]; onChange: (value: string, option: { value: string; label: string }) => void; onCreateNew: (name: string) => void }
let toast: Toast | null = null
let board!: { assigneeFilter: string; currentUserName?: string; onAssigneeFilterChange: (name: string) => void; onAddOpportunity: () => void }
const nothing = () => null
mockModule("next/navigation", { useSearchParams: () => params, useRouter: () => router, usePathname: () => "/admin/opportunities" })
mockModule("../../components/AdminRoleGuard", { AdminRoleGuard: ({ children }: { children: ReactNode }) => children })
mockModule("../../components/admin/HowItWorks", { HowItWorks: nothing })
mockModule("../../components/crm/Combobox", { Combobox: (props: typeof picker & { ariaLabel?: string }) => { if (props.ariaLabel === "Client / company") picker = props; return null } })
mockModule("../../components/admin/DetailDrawer", { DetailDrawer: (props: { children: ReactNode }) => props.children })
mockModule("../../components/crm", {
  Toast: (props: { toast: Toast | null }) => { toast = props.toast; return null },
  DashboardView: nothing,
  PipelineView: nothing,
  OpportunitiesKanbanView: (props: typeof board) => { board = props; return null },
  ClientsView: nothing,
  TasksView: nothing,
  ClientDetailDrawer: nothing,
  OpportunityDetailDrawer: (props: typeof drawer) => { drawer = props; return form && createElement(form, props as never) },
  TaskDetailDrawer: nothing,
  LinkedTasksPanel: nothing,
})
const OpportunitiesPage = load("../../app/admin/opportunities/page").default

// Let fetch chains (fetch -> json -> setState) finish inside act.
async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}
async function mount() {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(OpportunitiesPage)))
  await settle()
  return root
}
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount() })
  document.body.innerHTML = ""
  globalThis.fetch = originalFetch
  toast = null
  form = null
})
after(() => dom.window.close())

/** Production-shaped backend: a plain list read is served from a stale instance cache. */
function backend(put: (body: Record<string, unknown>) => Response) {
  let stored = deal("proposal")
  const listReads: string[] = []
  globalThis.fetch = async (input, options) => {
    const url = String(input)
    if (url === "/api/admin/crm/clients" && options?.method === "PUT") {
      const body = JSON.parse(String(options.body)) as Record<string, unknown>
      const res = put(body)
      if (res.ok) stored = { ...stored, ...body } as Client
      return res
    }
    if (url.startsWith("/api/admin/crm/clients")) {
      listReads.push(url)
      // Only a fresh read sees the write; the cached read still has the old stage.
      return response({ clients: [url.includes("fresh=1") ? stored : deal("proposal")] })
    }
    if (url === "/api/auth/session") return response({ user: { email: "me@example.com", name: "Me" } })
    if (url === "/api/admin/team-members") return response({ success: true, data: [] })
    if (url === "/api/admin/crm") return response({ stats: {}, pipeline: [] })
    if (url.startsWith("/api/admin/crm/tasks")) return response({ tasks: [] })
    return response({})
  }
  return { listReads, stored: () => stored }
}

test("Closed Lost save closes the drawer, drops the deep link and reloads fresh", async () => {
  params = new URLSearchParams("tab=pipeline&openOpportunity=deal-1")
  replacements.length = 0
  const store = backend(() => response({ success: true }))
  const root = await mount()
  assert.equal(drawer.open, true, "deep link opens the deal")
  assert.equal(drawer.formData.disposition, "proposal")

  await act(async () => drawer.onFormChange({ ...drawer.formData, disposition: "closed_lost" }))
  await act(async () => { await drawer.onSave() })
  // Let the post-save reload land while the router still shows the old URL.
  await settle()
  await act(async () => root.render(createElement(OpportunitiesPage)))

  assert.equal(store.stored().disposition, "closed_lost", "the PUT carried Closed Lost")
  assert.equal(drawer.open, false, "the reload must not reopen the drawer it just closed")
  assert.equal(replacements.at(-1), "/admin/opportunities?tab=pipeline", "the deep link is dropped")
  assert.ok(store.listReads.includes("/api/admin/crm/clients?fresh=1"), "the post-save reload skips the list cache")
  assert.equal(toast?.type, "success")

  // Once the router applies the replacement, a later deep link opens the saved stage.
  params = new URLSearchParams("tab=pipeline")
  await act(async () => root.render(createElement(OpportunitiesPage)))
  params = new URLSearchParams("tab=pipeline&openOpportunity=deal-1")
  await act(async () => root.render(createElement(OpportunitiesPage)))
  await settle()
  assert.equal(drawer.open, true)
  assert.equal(drawer.formData.disposition, "closed_lost")
})

test("a failed save keeps the drawer open and shows the server's error", async () => {
  params = new URLSearchParams("tab=pipeline&openOpportunity=deal-1")
  replacements.length = 0
  backend(() => response({ error: "Failed to update client" }, 500))
  await mount()
  await act(async () => drawer.onFormChange({ ...drawer.formData, disposition: "closed_lost" }))
  await act(async () => { await drawer.onSave() })
  await settle()
  assert.equal(drawer.open, true, "edits stay on screen")
  assert.equal(drawer.formData.disposition, "closed_lost")
  assert.equal(toast?.type, "error")
  assert.match(toast?.message ?? "", /not saved: Failed to update client/)
  assert.ok(!replacements.some((u) => !u.includes("openOpportunity=deal-1")), "the deep link stays")
})

test("a new deal for a client chosen in the form is sent with the link to that client (TSK-181)", async () => {
  params = new URLSearchParams("tab=pipeline&new=opportunity")
  backend(() => response({ success: true }))
  const reads = globalThis.fetch
  let sent: Record<string, unknown> | null = null
  globalThis.fetch = async (input, options) => (options?.method === "POST" && String(input) === "/api/admin/crm/clients" ? ((sent = JSON.parse(String(options.body))), response({ success: true }, 201)) : reads(input, options))
  await mount()
  await act(async () => drawer.onFormChange({ ...drawer.formData, company_name: "Example Works", brand: "434 Media", linked_company_id: "client-1" }))
  await act(async () => { await drawer.onSave() })
  await settle()
  assert.deepEqual([sent!["company_name"], sent!["client_id"], sent!["is_opportunity"]], ["Example Works", "client-1", true])
})

// ---- The client of a stored deal, chosen in the real form ----
const works = { id: "client-1", name: "Dana Example", company_name: "Example Works", status: "active", contacts: [{ id: "c1", first_name: "Dana", last_name: "Example", is_primary: true }] } as unknown as Client
const museum = { id: "client-2", name: "Lee Example", company_name: "Sample Museum", status: "active", contacts: [{ id: "c2", first_name: "Lee", last_name: "Example", is_primary: true }] } as unknown as Client
const linked = { ...deal("proposal"), name: "Dana Example", company_name: "Example Works", client_id: "client-1", contacts: works.contacts } as Client
type Sent = Record<string, unknown> & { method: string }

/** Opens deal-1 (or, with no `stored`, the board's form for a new one) and returns what each later save sends about a deal. */
async function openForm(clients: Client[], stored = true) {
  form = load("../../components/crm/OpportunityDetailDrawer").OpportunityDetailDrawer
  params = new URLSearchParams(stored ? "tab=pipeline&openOpportunity=deal-1" : "tab=pipeline")
  backend(() => response({ success: true }))
  const reads = globalThis.fetch
  const sent: Sent[] = []
  globalThis.fetch = async (input, options) => {
    if (!String(input).startsWith("/api/admin/crm/clients")) return reads(input, options)
    if (!options?.method) return response({ clients })
    const body = JSON.parse(String(options.body)) as Record<string, unknown>
    if (body.is_opportunity) sent.push({ method: options.method, ...body })
    return response({ success: true })
  }
  await mount()
  if (!stored) await act(async () => board.onAddOpportunity())
  assert.equal(drawer.open, true)
  return sent
}
const choose = (name: string) => act(async () => { const option = picker.options.find((o) => o.label === name)!; picker.onChange(option.value, option) })
const type = (name: string) => act(async () => picker.onCreateNew(name))
const save = async () => { await act(async () => { await drawer.onSave() }); await settle() }

test("choosing another client on a stored deal moves its link along with its name", async () => {
  const sent = await openForm([works, museum, linked])
  await choose("Sample Museum")
  assert.equal(drawer.formData.client_id, "client-2", "the form's own Customer 360 button follows")
  await save()
  assert.deepEqual(sent.map((s) => [s.method, s.id, s.company_name, s.client_id]), [["PUT", "deal-1", "Sample Museum", "client-2"]])
})

test("a client the CRM knows only from its deals takes the old link off: there is no record to link to", async () => {
  const other = { ...deal("proposal"), id: "deal-2", company_name: "Harbor Trust" } as Client
  const sent = await openForm([works, linked, other])
  await choose("Harbor Trust")
  await save()
  assert.deepEqual(sent.map((s) => [s.method, s.id, s.company_name, s.client_id]), [["PUT", "deal-1", "Harbor Trust", null]])
})

test("typing a new client name on a stored deal changes that deal, and does not make a second", async () => {
  const sent = await openForm([works, museum, linked])
  await type("Quiet Orchard")
  await save()
  assert.deepEqual(sent.map((s) => [s.method, s.id, s.company_name, s.client_id]), [["PUT", "deal-1", "Quiet Orchard", null]])
  assert.deepEqual((sent[0].contacts as { first_name: string }[]).map((c) => c.first_name), ["Dana"], "the deal keeps the people it has")
})

test("an edit that leaves the client alone sends nothing about it", async () => {
  const about = (s: Sent) => ["company_name", "client_id"].filter((field) => field in s)
  const untouched: [string, Client[], () => Promise<unknown>][] = [
    ["another field", [works, museum, linked], async () => {}],
    ["the same client chosen again", [works, museum, linked], () => choose("Example Works")],
    ["another client, then back", [works, museum, linked], async () => { await choose("Sample Museum"); await choose("Example Works") }],
    ["a new name, then back", [works, museum, linked], async () => { await type("Quiet Orchard"); await choose("Example Works") }],
    // A contact moved to the Lookup is not on the list, and the deal is still linked to it.
    ["the same name, linked to a client the list leaves out", [museum, linked], () => choose("Example Works")],
    ["the same name, linked to the second of two clients by that name", [{ ...works, id: "client-0" }, works, linked], () => choose("Example Works")],
  ]
  for (const [label, clients, edit] of untouched) {
    const sent = await openForm(clients)
    await edit()
    assert.deepEqual([drawer.formData.company_name, drawer.formData.client_id], ["Example Works", "client-1"], label)
    await act(async () => drawer.onFormChange({ ...drawer.formData, title: "Changed" }))
    await save()
    assert.deepEqual(sent.map((s) => [s.method, s.id, s.title, about(s)]), [["PUT", "deal-1", "Changed", []]], label)
    await act(async () => { for (const root of roots.splice(0)) root.unmount() })
  }
})

test("a deal with no link gets one when its client is chosen, and one with no client name of its own keeps its name", async () => {
  const bare = { ...linked, client_id: undefined } as Client
  const sent = await openForm([works, bare])
  await choose("Example Works")
  await save()
  assert.deepEqual(sent.map((s) => [s.method, s.id, s.company_name, s.client_id]), [["PUT", "deal-1", "Example Works", "client-1"]])
  await act(async () => { for (const root of roots.splice(0)) root.unmount() })
  // The form shows such a deal under its card's name; the name is stored with the first save, as before.
  const unnamed = await openForm([{ ...bare, name: "Example Works", company_name: "", contacts: [] } as Client])
  await save()
  assert.deepEqual(unnamed.map((s) => [s.method, s.company_name, "client_id" in s]), [["PUT", "Example Works", false]])
})

test("a new deal is linked to the client chosen in the form, and not to a name typed after it", async () => {
  for (const [typed, link] of [[null, "client-2"], ["Quiet Orchard", undefined]] as const) {
    const sent = await openForm([works, museum], false)
    await choose("Sample Museum")
    if (typed) await type(typed)
    assert.equal(drawer.formData.client_id, undefined, "the Customer 360 button is for a stored deal")
    await act(async () => drawer.onFormChange({ ...drawer.formData, brand: "434 Media" }))
    await save()
    assert.deepEqual(sent.map((s) => [s.method, s.company_name, s.client_id]), [["POST", typed ?? "Sample Museum", link]])
    await act(async () => { for (const root of roots.splice(0)) root.unmount() })
  }
})

test("a follow-up card links to its exact opportunity, whatever name it is assigned to", async () => {
  process.env.ADMIN_FOUNDER_EMAIL = "founder@example.com"
  mockModule("../../lib/auth", { getSession: async () => ({ email: "me@example.com" }), isAuthorizedAdmin: () => true })
  mockModule("../../lib/firestore-leads", { getLeads: async () => [] })
  const today = new Date().toISOString().split("T")[0]
  mockModule("../../lib/firestore-crm", { getClients: async () => [{ ...deal("proposal"), created_by: "me@example.com", next_followup_date: today }] })
  const { GET } = load("../../app/api/admin/followups/route") as { GET: () => Promise<Response> }
  const body = await (await GET()).json() as { items: Array<{ type: string; href: string }> }
  const item = body.items.find((i) => i.type === "opportunity")
  assert.equal(item?.href, "/admin/opportunities?tab=pipeline&openOpportunity=deal-1")
})

test("the dashboard's Active Opportunities leaves out archived deals, whatever stage they still carry", async () => {
  globalThis.fetch = async () => response({})
  const { DashboardView } = load("../../components/crm/DashboardView") as typeof import("../../components/crm/DashboardView")
  const open = { ...deal("proposal"), id: "open-1", title: "Open deal", is_archived: false } as Client
  // Production, 2026-11-19: archived on Jul 5 but still at Proposal.
  const archived = { ...deal("proposal"), id: "arch-1", title: "Archived deal", is_archived: true, archived_at: "2026-07-05T23:53:29.316Z" } as Client
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  const props = {
    stats: null, pipeline: [], clients: [open, archived], tasks: [],
    onViewChange: () => {}, onShowClientForm: () => {}, onClientClick: () => {}, onOpportunityClick: () => {}, onTaskClick: () => {},
    currentUser: null,
  } as unknown as Parameters<typeof DashboardView>[0]
  await act(async () => root.render(createElement(DashboardView, props)))
  await settle()
  const text = container.textContent ?? ""
  assert.match(text, /Active Opportunities\(1\)/)
  assert.match(text, /Open deal/)
  assert.doesNotMatch(text, /Archived deal/)
})

// ---- /api/admin/crm: the quota warning needs a quota error, not an empty store ----
async function crmDashboard(reads: { clients?: () => Promise<unknown[]>; tasks?: () => Promise<unknown[]>; viewer?: () => Promise<unknown> }) {
  mockModule("../../lib/auth", { getSession: async () => ({ email: "me@example.com" }), isAuthorizedAdmin: () => true })
  // A staff member; the founder's rows are an invented founder's (lib/founder-rows.ts).
  mockModule("../../lib/founder-rows-server", { taskViewerOf: reads.viewer ?? (async () => ({ founder: false, name: "Me", keys: { assignees: ["founder@example.test", "invented founder"] } })) })
  mockModule("../../lib/firestore-crm", {
    getClients: reads.clients ?? (async () => []),
    getOpportunities: async () => [],
    getSalesReps: async () => [],
    getAllTasks: reads.tasks ?? (async () => []),
  })
  const route = load.resolve("../../app/api/admin/crm/route")
  delete load.cache[route]
  const { GET } = load(route) as { GET: () => Promise<Response> }
  return await (await GET()).json() as { success?: boolean; warning?: string; counts?: { tasks: number }; recentActivity?: { id: string }[]; stats?: { tasksOverdue: number } }
}

test("the dashboard leaves the founder's rows out for staff: counts, overdue, recent activity; unreadable keys show none", async () => {
  const at = "2026-12-01T00:00:00.000Z"
  const tasks = async () => [
    { id: "his", title: "His", assigned_to: "Invented Founder", status: "not_started", due_date: "2026-01-01", updated_at: at },
    { id: "poli", title: "Polí's", source: "poli", status: "not_started", updated_at: at },
    { id: "theirs", title: "Theirs", assigned_to: "Me", status: "not_started", due_date: "2026-01-01", updated_at: at },
  ]
  const staff = await crmDashboard({ tasks })
  assert.equal(staff.counts?.tasks, 1)
  assert.equal(staff.stats?.tasksOverdue, 1)
  assert.deepEqual(staff.recentActivity?.map((r) => r.id), ["theirs"])
  const founder = await crmDashboard({ tasks, viewer: async () => ({ founder: true }) })
  assert.equal(founder.counts?.tasks, 3)
  const quiet = console.error
  console.error = () => {}
  try {
    const unknown = await crmDashboard({ tasks, viewer: async () => { throw new Error("no founder address") } })
    assert.equal(unknown.counts?.tasks, 0)
    assert.ok(unknown.warning, "the page says some data could not be loaded")
  } finally {
    console.error = quiet
  }
})

test("an empty store is not a quota error", async () => {
  const body = await crmDashboard({})
  assert.equal(body.success, true)
  assert.equal(body.warning, undefined)
})

test("a RESOURCE_EXHAUSTED read shows the quota warning; another failure says data may be incomplete", async () => {
  const quiet = console.error
  console.error = () => {}
  try {
    const quota = Object.assign(new Error("8 RESOURCE_EXHAUSTED: Quota exceeded."), { code: 8 })
    const exhausted = await crmDashboard({ clients: async () => { throw quota } })
    assert.match(exhausted.warning ?? "", /quota exceeded/i)
    const other = await crmDashboard({ tasks: async () => { throw Object.assign(new Error("14 UNAVAILABLE"), { code: 14 }) } })
    assert.ok(other.warning && !/quota/i.test(other.warning), "a non-quota failure is not called a quota error")
  } finally {
    console.error = quiet
  }
})

test("the deal form offers the hand-on and the delete to the deal's creator and the founder, not to its assignee (TSK-179)", async () => {
  // The server sends a person the deals that are theirs, each with who created it, and says whether they are all there are.
  const listed = (amounts_scope: string) => {
    globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.startsWith("/api/admin/crm/clients")) return response({ clients: [{ ...deal("proposal"), id: "deal-mine", created_by: "me@example.com" }, { ...deal("proposal"), id: "deal-assigned", created_by: "someone.else@example.com" }, { ...deal("proposal"), id: "deal-older" }], amounts_scope })
      if (url === "/api/auth/session") return response({ user: { email: "Me@example.com", name: "Me" } })
      if (url === "/api/admin/team-members") return response({ success: true, data: [] })
      if (url === "/api/admin/crm") return response({ stats: {}, pipeline: [] })
      if (url.startsWith("/api/admin/crm/tasks")) return response({ tasks: [] })
      return response({})
    }
  }
  for (const [id, scope, gives] of [["deal-mine", "own", true], ["deal-assigned", "own", false], ["deal-older", "own", false], ["deal-assigned", "all", true], ["deal-older", "all", true]] as const) {
    listed(scope)
    params = new URLSearchParams(`tab=pipeline&openOpportunity=${id}`)
    const root = await mount()
    assert.deepEqual([drawer.open, drawer.formData.existing_company_id, drawer.mayGive], [true, id, gives], `${id}, ${scope}`)
    await act(async () => root.unmount())
    roots.splice(roots.indexOf(root), 1)
  }
})

test("the board opens on every deal a person was sent, and on the founder's own cards for him (TSK-179)", async () => {
  // One they created may be assigned to somebody else: opening on their own name would hide it, and shrink "your deals".
  for (const [scope, opensOn] of [["own", "all"], ["all", "Me Myself"]] as const) {
    globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.startsWith("/api/admin/crm/clients")) return response({ clients: [deal("proposal")], amounts_scope: scope })
      if (url === "/api/auth/session") return response({ user: { email: "me@example.com", name: "Me" } })
      if (url === "/api/admin/team-members") return response({ success: true, data: [{ email: "Me@example.com", name: "Me Myself", isActive: true }] })
      if (url === "/api/admin/crm") return response({ stats: {}, pipeline: [] })
      if (url.startsWith("/api/admin/crm/tasks")) return response({ tasks: [] })
      return response({})
    }
    params = new URLSearchParams("tab=pipeline")
    const root = await mount()
    assert.deepEqual([board.assigneeFilter, board.currentUserName], [opensOn, scope === "all" ? opensOn : undefined], scope)
    await act(async () => board.onAssigneeFilterChange("Someone Else"))
    assert.equal(board.assigneeFilter, "Someone Else", "a filter picked by hand stays")
    await act(async () => board.onAssigneeFilterChange("all"))
    assert.equal(board.assigneeFilter, "all")
    await act(async () => root.unmount())
    roots.splice(roots.indexOf(root), 1)
  }
})

import { strict as assert } from "node:assert"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { test } from "node:test"
import { BLOCKED, blockedBy } from "./support/blocklist"

/**
 * Keeps the walkthrough's block list (support/blocklist.ts) in step with the code (TSK-86). It follows every route
 * under app/api through its imports, at any depth, to the modules that actually reach a third party (SINKS: Resend,
 * Mailchimp, Slack, Apollo, a model, Blob storage, Meta, Canva, QuickBooks, Google Contacts), and fails when a route
 * that reaches one, or that calls requireFounder, has a write the block list lets through. A flagged route that is
 * safe to write to has an entry in EXEMPT saying why.
 *
 * It follows imports, not words: a comment that mentions Resend flags nothing, and a route that calls a notifier that
 * calls Resend is flagged. Runs in the verify check with no browser and no network:
 * `tsx --test e2e/walkthrough/blocklist.test.ts`.
 */

const ROOT = join(__dirname, "..", "..")
const API = join(ROOT, "app", "api")

type Kind = "send" | "spend" | "publish" | "finance" | "connect" | "founder"

/** Modules and packages that talk to a third party, by what reaching them means. */
const SINKS: { kind: Kind; modules: string[]; packages?: RegExp }[] = [
  {
    kind: "send",
    modules: [
      "lib/resend.ts",
      "lib/mailchimp-config.ts",
      "lib/newsletter-subscribe.ts",
      "lib/mailchimp-opt-out.ts",
      "lib/mailchimp-welcome-on-confirm.ts",
      "lib/slack/api.ts",
      "lib/owned-meta-slack.ts",
      // Server-side analytics: a GA4 Measurement Protocol event is a send to Google.
      "lib/ga4-measurement-protocol.ts",
    ],
    packages: /^(resend|@slack\/|@mailchimp\/)/,
  },
  {
    kind: "spend",
    modules: ["lib/prospecting/apollo.ts", "lib/ai-gateway-text.ts", "lib/ai-generate.ts", "lib/lead-research.ts"],
    packages: /^(@vercel\/blob|ai$|@ai-sdk\/)/,
  },
  { kind: "publish", modules: ["lib/instagram-publishing.ts", "lib/owned-meta-connection.ts", "lib/canva-export.ts"] },
  { kind: "finance", modules: ["lib/quickbooks.ts"] },
  { kind: "connect", modules: ["lib/google-contacts/client.ts"] },
]

/**
 * The writes a journey makes to a route the scan flags, by method, each with the reason it is safe. Every other write on
 * these routes is blocked in support/blocklist.ts; an exemption covers only the methods it names.
 */
const EXEMPT: Record<string, { methods: readonly string[]; why: string }> = {
  "/api/admin/crm/tasks": {
    methods: ["PUT", "DELETE"],
    why:
      "Reaches Resend only because lib/next-owner-server.ts imports readCatalog from lib/connector-434/dispatch.ts, a " +
      "module that also dispatches agent intake; nothing on the tasks path sends. The To do journey comments on its own " +
      "task (PUT) and tries a delete it must be refused (DELETE).",
  },
  "/api/admin/crm/clients": {
    methods: ["PUT"],
    why:
      "Sends a GA4 event only when a deal moves to closed_won (lib/opportunity-won.ts). The Opportunities journey moves " +
      "its deal to proposal, changes its amount and tries a hand-on it must be refused; it wins no deal.",
  },
  "/api/admin/leads/x": {
    methods: ["PATCH"],
    why:
      "Sends a GA4 event only when a lead's status moves to engaged (updateLead in lib/firestore-leads.ts). The Leads " +
      "journey adds notes and tries a reassignment it must be refused; it changes no status.",
  },
  "/api/admin/crm/cohort-tasks": {
    methods: ["PATCH"],
    why:
      "Sends only when a starred deliverable moves to completed (notifyCohortDeliverableShipped). The walkthrough's " +
      "cohort task is not a deliverable, and the Cohorts journey moves it to in_progress.",
  },
}

/** Routes whose reads are a third-party connect or callback: blocked for every method, not only writes. */
const CONNECT = /(^|\/)(oauth|connect|callback|authorize)(\/|$)/

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

function routeFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...routeFiles(full))
    else if (name === "route.ts" || name === "route.tsx") out.push(full)
  }
  return out
}

/** The URL path of a route file, each dynamic segment filled with "x" and route groups dropped. */
function urlPathOf(file: string): string {
  const segs = relative(join(ROOT, "app"), file).split(sep).slice(0, -1)
  return "/" + segs.filter((s) => !/^\(.*\)$/.test(s)).map((s) => (s.startsWith("[") ? "x" : s)).join("/")
}

function exportedMethods(source: string): string[] {
  return METHODS.filter((m) =>
    new RegExp(`export\\s+(async\\s+)?function\\s+${m}\\b|export\\s+const\\s+${m}\\b|export\\s*\\{[^}]*\\b${m}\\b[^}]*\\}`).test(source),
  )
}

const sourceCache = new Map<string, string>()
function read(file: string): string {
  let s = sourceCache.get(file)
  if (s === undefined) {
    s = readFileSync(file, "utf8")
    sourceCache.set(file, s)
  }
  return s
}

/** Runtime import specifiers: static imports and re-exports (not `import type`), and dynamic import(). */
function importsOf(source: string): string[] {
  const out: string[] = []
  for (const m of source.matchAll(/^\s*(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+["']([^"']+)["']/gm)) if (!m[1]) out.push(m[2])
  for (const m of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) out.push(m[1])
  // import("x").Name is a type; import("x") on its own, or with .then or .catch, loads the module.
  for (const m of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)(?!\.(?!then\b|catch\b)[A-Za-z_$])/g)) out.push(m[1])
  return out
}

function resolveImport(spec: string, fromFile: string): string | null {
  let base: string
  if (spec.startsWith("@/")) base = join(ROOT, spec.slice(2))
  else if (spec.startsWith(".")) base = join(fromFile, "..", spec)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // not this candidate
    }
  }
  return null
}

const SINK_OF = new Map<string, Kind>()
for (const sink of SINKS) for (const m of sink.modules) SINK_OF.set(join(ROOT, m), sink.kind)

/** The sink kinds a module reaches through its runtime imports, at any depth. */
const reachCache = new Map<string, Set<Kind>>()
function reaches(file: string, stack = new Set<string>()): Set<Kind> {
  const cached = reachCache.get(file)
  if (cached) return cached
  const kinds = new Set<Kind>()
  const own = SINK_OF.get(file)
  if (own) kinds.add(own)
  stack.add(file)
  for (const spec of importsOf(read(file))) {
    for (const sink of SINKS) if (sink.packages?.test(spec)) kinds.add(sink.kind)
    const target = resolveImport(spec, file)
    if (!target || stack.has(target)) continue
    for (const k of reaches(target, stack)) kinds.add(k)
  }
  stack.delete(file)
  // A module on a cycle can be cached before its cycle closes; the scan only needs "reaches a sink at all", and every
  // module on the cycle is still visited from the route, so the union over the route stays complete.
  reachCache.set(file, kinds)
  return kinds
}

interface Route {
  /** The URL path with each dynamic segment filled in ("/api/admin/leads/x/send-outreach"). */
  path: string
  file: string
  methods: string[]
  kinds: Kind[]
}

const ROUTES: Route[] = routeFiles(API).map((file) => {
  const source = read(file)
  const kinds = new Set(reaches(file))
  if (/\brequireFounder\s*\(/.test(source)) kinds.add("founder")
  return { path: urlPathOf(file), file: relative(ROOT, file), methods: exportedMethods(source), kinds: [...kinds].sort() }
})

test("the scan finds the API and its sinks", () => {
  assert.ok(ROUTES.length > 100, `found only ${ROUTES.length} routes under app/api`)
  for (const sink of SINKS) {
    for (const m of sink.modules) assert.doesNotThrow(() => statSync(join(ROOT, m)), `the sink ${m} is gone: update SINKS`)
  }
  const known: [string, Kind][] = [
    ["/api/admin/leads/x/send-outreach", "send"],
    ["/api/admin/prospecting/search", "spend"],
    ["/api/upload", "spend"],
    ["/api/admin/finance", "finance"],
  ]
  for (const [path, kind] of known) {
    assert.ok(ROUTES.find((r) => r.path === path)?.kinds.includes(kind), `the scan no longer sees that ${path} reaches ${kind}`)
  }
})

test("every write to a route that sends, spends, publishes, touches finance, connects or is the founder's is blocked", () => {
  const unblocked: string[] = []
  for (const route of ROUTES) {
    if (!route.kinds.length) continue
    for (const method of route.methods) {
      if (!WRITE_METHODS.has(method) && !CONNECT.test(route.path)) continue
      if (EXEMPT[route.path]?.methods.includes(method)) continue
      if (!blockedBy(method, route.path)) unblocked.push(`${method} ${route.path} (${route.kinds.join(", ")})`)
    }
  }
  assert.deepEqual(unblocked, [], "Block these in e2e/walkthrough/support/blocklist.ts, or exempt them here with a reason")
})

test("every exemption names a route the scan still flags, and methods it exports and does not block", () => {
  for (const [path, { methods }] of Object.entries(EXEMPT)) {
    const route = ROUTES.find((r) => r.path === path)
    assert.ok(route, `EXEMPT names ${path}, which is gone`)
    assert.ok(route.kinds.length, `EXEMPT names ${path}, which no longer reaches a sink`)
    for (const method of methods) {
      assert.ok(route.methods.includes(method), `EXEMPT names ${method} ${path}, which the route does not export`)
      assert.equal(blockedBy(method, path), null, `EXEMPT names ${method} ${path}, which the block list blocks`)
    }
  }
  assert.ok(blockedBy("POST", "/api/admin/crm/tasks"), "creating a task is blocked")
  assert.ok(blockedBy("DELETE", "/api/admin/crm/clients"), "deleting a deal is blocked")
  assert.ok(blockedBy("DELETE", "/api/admin/leads/abc"), "deleting a lead is blocked")
  assert.equal(blockedBy("PATCH", "/api/admin/leads/abc"), null, "the Leads journey's notes")
})

test("every block rule still matches a route", () => {
  for (const rule of BLOCKED) {
    assert.ok(ROUTES.some((r) => rule.pattern.test(r.path)), `the block rule ${rule.pattern} (${rule.why}) matches no route`)
  }
})

test("blockedBy refuses writes and lets a page's own reads through", () => {
  assert.ok(blockedBy("POST", "/api/admin/leads/abc/send-outreach"))
  assert.ok(blockedBy("post", "/api/admin/leads/abc/send-outreach/"))
  assert.equal(blockedBy("GET", "/api/admin/leads/abc/sequence"), null)
  assert.ok(blockedBy("GET", "/api/admin/finance"), "finance is blocked for reads too")
  assert.ok(blockedBy("GET", "/api/admin/core/google-contacts/connect"))
  assert.equal(blockedBy("PUT", "/api/admin/crm/tasks"), null, "the To do journey comments on its own task")
  assert.equal(blockedBy("POST", "/api/auth/signin/firebase"), null, "signing in is not blocked")
})

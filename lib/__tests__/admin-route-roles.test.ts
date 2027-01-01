/**
 * Offline. The admin role matrix (security log ADM-5 and ADM-6; founder decision 2026-12-08 on Entry 63, item F7).
 *
 * 1. Every handler under app/api/admin makes an explicit role choice. A handler on plain requireAdmin (or a bare
 *    getSession) admits every role, crm_only and interns included, so it must be listed in PLAIN below with a reason.
 *    A new plain handler fails this test until someone adds it here, in a pull request the founder reviews (lane 2).
 *    An entry whose handler is gone or no longer plain fails too, so the list stays exact.
 * 2. The destructive, external and paid handlers the matrix moved call requireFullAdmin; the own-record ones check
 *    ownership. MOVED and OWNERSHIP below are the list in the pull request.
 * 3. Pages: every ADMIN_PAGE_ROLES entry narrower than all roles has a server gate (a layout.tsx calling gateAdminPage
 *    with its path), founder pages call the founder guard, and every page's AdminRoleGuard roles match the table.
 * 4. Every other route under app/api (review 2026-12-09, H2): a handler outside app/api/admin is on a narrowing guard,
 *    or listed in OUTSIDE with what admits a caller (a plain admin session, a cron secret, a webhook signature, a
 *    signed token, the bot check) and the call that must still be there. A new route anywhere in app/api fails until
 *    someone classifies it here.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { ADMIN_PAGE_ROLES, adminPageRoles, canOpenAdminPage, changesAny, ownsRecord } from "../admin-roles"
import { STEP_UP, type StepUpAction } from "../founder-step-up"

const ROOT = join(__dirname, "..", "..")
const API_ROOT = join(ROOT, "app", "api")
const API = join(API_ROOT, "admin")
const PAGES = join(ROOT, "app", "admin")
const METHODS = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS"

/** A guard that narrows who may act: a role, the founder, the content permission, or ownership (hasFullAdmin). */
const STRONG = /\b(requireFullAdmin|requireSuperAdmin|requireFounder|requireSendCapable|requireContentRunner|requireContactsOwner|requireStaff|hasFullAdmin|isCrmSuperAdmin|canRunContent|canSend|isOwnerEmail|founderPageAccess)\s*\(/
/** A guard that admits every signed-in role. */
const PLAIN_GUARD = /\b(requireAdmin|getSession|getSessionWithExpiry)\s*\(/

// Reasons a handler may stay open to every role.
const READ = "a read: every role reads (F7)"
const CREATE = "creates a record: crm_only and interns keep create (F7); not destructive, external or paid"
const EDIT = "edits a record: crm_only and interns keep edit (F7); not destructive, external or paid"
const SELF = "acts only on the caller's own profile or notifications"
const NOTIFY = "an internal notice to a team member about a task assignment or comment, sent as part of task work"
const ASK = "the Ask panel: the person's own admin-ask permission and the Agents page switch decide (lib/ask/policy.ts)"
const OWN_GUARD = "its own guard, requireAuth: a full admin session or CRON_SECRET (role matrix)"
const CANVA = "guarded inside lib/canva-connect.ts: super admin only, production only"

/** Handlers on plain requireAdmin / getSession, each with the reason it is open to every role. */
const PLAIN: Record<string, string> = {
  "analytics/annotations GET": READ,
  "analytics/goals GET": READ,
  "analytics/goals/evaluate GET": READ,
  "ask GET": READ,
  "ask POST": ASK,
  "ask/confirm POST": ASK,
  "ask/undo POST": ASK,
  "audiences/partner-list-members GET": READ,
  "audiences/partner-list-members/[id] GET": READ,
  "audiences/partner-list-members/[id] PATCH": EDIT,
  "core/activities POST": CREATE,
  "core/affiliations POST": CREATE,
  "core/inbox GET": READ,
  "core/inbox/[activityId]/triage POST": CREATE,
  "core/inbox/[activityId]/triage/undo POST": CREATE,
  "core/lookup GET": READ,
  "core/lookup/restore POST": EDIT,
  "core/organizations GET": READ,
  "core/organizations POST": CREATE,
  "core/organizations/[id] GET": READ,
  "core/organizations/[id] PATCH": EDIT,
  "core/people GET": READ,
  "core/people POST": CREATE,
  "core/people/[id] GET": READ,
  "core/people/[id] PATCH": EDIT,
  "crm GET": READ,
  "crm/assets GET": READ,
  "crm/builders GET": READ,
  "crm/clients GET": READ,
  "crm/clients POST": CREATE,
  "crm/clients PUT": EDIT + "; a deal is not found for anyone it is not theirs, and what a save may change is clientSaveFor (lib/deal-amounts.ts, TSK-179)",
  "crm/clients/[id]/360 GET": READ,
  "crm/cohort-tasks GET": READ,
  "crm/cohort-tasks POST": CREATE,
  "crm/cohort-tasks/[id]/comment POST": CREATE,
  "crm/cohorts GET": READ,
  "crm/content-posts GET": READ,
  "crm/content-posts POST": CREATE,
  "crm/content-posts/ingest-asset POST": EDIT,
  "crm/content-posts/models GET": READ,
  "crm/decks GET": READ,
  "crm/decks POST": CREATE,
  "crm/decks/[id] GET": READ,
  "crm/decks/[id] PATCH": EDIT,
  "crm/generate-asset GET": READ,
  "crm/notifications GET": READ,
  "crm/notifications PATCH": SELF,
  "crm/notifications POST": NOTIFY,
  "crm/opportunities GET": READ,
  "crm/painpoints GET": READ,
  "crm/painpoints POST": CREATE,
  "crm/pm-records GET": READ,
  "crm/pm-records POST": CREATE,
  "crm/pm-records PUT": EDIT,
  "crm/sales-reps GET": READ,
  "crm/sales-reps POST": CREATE,
  "crm/sales-reps PUT": EDIT,
  "crm/tags GET": READ,
  "crm/tasks GET": READ,
  "crm/tasks POST": CREATE,
  "email-lists-firestore GET": READ,
  "event-registrations GET": READ,
  "event-registrations PATCH": EDIT,
  "event-registrations POST": CREATE,
  "events GET": READ,
  "events POST": CREATE,
  "events-aims GET": READ,
  "events-aims POST": CREATE,
  "events-aims/[id] GET": READ,
  "events-aims/[id] PUT": EDIT,
  "events/[id] GET": READ,
  "events/[id] PATCH": EDIT,
  "events/summary GET": READ,
  "followups GET": READ,
  "instagram/attributed-leads GET": READ,
  "kpis/email-benchmarks GET": READ,
  "kpis/funnel GET": READ,
  "kpis/lead-quality GET": READ,
  "leads GET": READ,
  "leads POST": CREATE,
  "leads/[id] GET": READ,
  "leads/[id]/convert POST": CREATE,
  "leads/import-partner-list POST": CREATE,
  "mailchimp/member GET": READ,
  "mailchimp/subscriber-map GET": READ,
  "mailchimp/sync-audit GET": READ,
  "migrate-partner-leads-to-audience POST": OWN_GUARD,
  "owned-meta/canva/callback GET": CANVA,
  "owned-meta/canva/connect GET": CANVA,
  "profile GET": SELF,
  "profile PATCH": SELF,
  "project-management GET": READ,
  "project-management POST": CREATE,
  "project-management PUT": EDIT,
  "prospecting/budget GET": READ,
  "sops GET": READ,
  "sops POST": CREATE,
  "sops PUT": EDIT,
  "submissions/bulk-convert-leads POST": CREATE,
  "submissions/cross-source-dupes GET": READ,
  "submissions/inbox GET": READ,
  "submissions/states GET": READ,
  "submissions/states POST": CREATE,
  "submissions/states/bulk POST": CREATE,
  "team-members GET": READ,
  "todo/mine GET": READ,
}

/** Moved to requireFullAdmin by the F7 matrix: destructive, external (Mailchimp, migrations) and paid (Apollo, models). */
const MOVED = [
  "analytics/annotations POST", "analytics/annotations DELETE", "analytics/goals POST", "analytics/goals/[id] PATCH",
  "analytics/goals/[id] DELETE", "audiences/partner-list-members/[id] DELETE", "crm/assets DELETE",
  "crm/content-posts DELETE", "crm/decks/[id] DELETE", "crm/pm-records DELETE", "crm/sales-reps DELETE", "crm/tags DELETE",
  "crm/tags POST", "crm/tasks/delete-team DELETE", "email-lists-firestore DELETE", "event-registrations DELETE",
  "events-aims/[id] DELETE", "events/[id] DELETE", "project-management DELETE", "sops DELETE",
  "email-signups/migrate-aimsatx POST", "email-signups/rollback-aimsatx-migration POST", "mailchimp/member-tag POST",
  "prospecting/approve POST", "prospecting/reveal POST", "prospecting/search POST",
  "prospecting/translate POST", "leads/[id]/research POST", "leads/[id]/generate-draft POST", "crm/generate-asset POST",
  // Review 2026-12-09, M3: the single-row partner-member POST records a consent source, which makes a member a
  // broadcast recipient. The bulk import and PATCH stay plain (F7) and cannot set it.
  "audiences/partner-list-members POST",
]

/** Open to every role for the caller's own records; full admins act on anyone's (hasFullAdmin + ownsRecord). */
const OWNERSHIP = [
  "crm/tasks PUT", "crm/tasks DELETE", "leads/[id] PATCH", "leads/[id] DELETE", "crm/cohort-tasks PATCH",
  "crm/cohort-tasks DELETE",
]

/** A deal is the founder's or its creator's to delete, by sign-in address: never by role, name or assignment (TSK-179). */
const DEAL_CREATOR = ["crm/clients DELETE"]

function files(dir: string, name: RegExp): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return files(p, name)
    return name.test(n) ? [p] : []
  })
}

/** The body of the function whose parameter list opens at `from`: brace-matched, skipping strings and comments. */
function bodyFrom(src: string, from: number): string {
  let i = src.indexOf("(", from)
  for (let depth = 0; i < src.length; i++) {
    if (src[i] === "(") depth++
    else if (src[i] === ")" && --depth === 0) break
  }
  const open = src.indexOf("{", i)
  let depth = 0
  for (let k = open; k < src.length; k++) {
    const c = src[k]
    if (c === '"' || c === "'" || c === "`") {
      for (k++; k < src.length && src[k] !== c; k++) if (src[k] === "\\") k++
      continue
    }
    if (c === "/" && src[k + 1] === "/") { k = src.indexOf("\n", k); if (k < 0) break; continue }
    if (c === "/" && src[k + 1] === "*") { k = src.indexOf("*/", k + 2) + 1; continue }
    if (c === "{") depth++
    else if (c === "}" && --depth === 0) return src.slice(open, k + 1)
  }
  return src.slice(open)
}

type Handler = { key: string; body: string | null }
function handlers(): Handler[] {
  const out: Handler[] = []
  for (const file of files(API, /^route\.(ts|tsx)$/)) {
    const route = relative(API, file).split(sep).slice(0, -1).join("/") || "."
    const src = readFileSync(file, "utf8")
    const fn = new RegExp(`export\\s+async\\s+function\\s+(${METHODS})\\s*\\(`, "g")
    for (let m; (m = fn.exec(src)); ) out.push({ key: `${route} ${m[1]}`, body: bodyFrom(src, m.index) })
    const other = new RegExp(`export\\s+(?:const|let|var)\\s+(${METHODS})\\b|export\\s*\\{[^}]*\\b(${METHODS})\\b`, "g")
    for (let m; (m = other.exec(src)); ) out.push({ key: `${route} ${m[1] || m[2]}`, body: null })
  }
  return out
}

const ALL = handlers()
const isStrong = (h: Handler) => h.body !== null && STRONG.test(h.body)

test("the scan finds the admin API", () => {
  assert.ok(ALL.length > 200, `only ${ALL.length} handlers found`)
})

test("every admin handler makes an explicit role choice: a narrowing guard, or a reasoned PLAIN entry", () => {
  const unexplained = ALL.filter((h) => !isStrong(h) && !(h.key in PLAIN)).map((h) =>
    `${h.key}${h.body === null ? " (not a plain async function)" : PLAIN_GUARD.test(h.body) ? " (plain requireAdmin)" : " (no guard found)"}`,
  )
  assert.deepEqual(unexplained, [], "add a role guard (lib/admin-roles.ts), or list the handler in PLAIN with a reason")
})

test("every PLAIN entry is a live handler that is still plain, with a reason", () => {
  const byKey = new Map(ALL.map((h) => [h.key, h]))
  for (const [key, reason] of Object.entries(PLAIN)) {
    const h = byKey.get(key)
    assert.ok(h, `${key}: no such handler; remove the entry`)
    assert.ok(!isStrong(h), `${key}: now guarded; remove the entry`)
    assert.ok(reason && reason.length > 10, `${key}: give a reason`)
  }
})

test("the destructive, external and paid handlers call requireFullAdmin", () => {
  const byKey = new Map(ALL.map((h) => [h.key, h]))
  for (const key of MOVED) {
    const h = byKey.get(key)
    assert.ok(h?.body, `${key}: not found`)
    assert.match(h.body, /\bawait\s+requireFullAdmin\(\)/, key)
    assert.doesNotMatch(h.body, /\bawait\s+requireAdmin\(\)/, `${key}: still calls requireAdmin`)
  }
})

test("own-record handlers check ownership for anyone below full admin", () => {
  const byKey = new Map(ALL.map((h) => [h.key, h]))
  for (const key of OWNERSHIP) {
    const h = byKey.get(key)
    assert.ok(h?.body, `${key}: not found`)
    assert.match(h.body, /hasFullAdmin\(/, key)
    // By the address and the roster's name, never the session's own name, which the person chose.
    assert.match(h.body, /ownsRecord\(await recordOwnerOf\(/, key)
    assert.doesNotMatch(h.body, /ownsRecord\((?!await recordOwnerOf\()/, key)
  }
})

test("a deal's delete is the founder's or its creator's, a client's a full admin's, and neither goes by name or assignment", () => {
  const byKey = new Map(ALL.map((h) => [h.key, h]))
  for (const key of DEAL_CREATOR) {
    const h = byKey.get(key)
    assert.ok(h?.body, `${key}: not found`)
    assert.match(h.body, /stored\.is_opportunity && !maySeeDeal\(viewer, stored\)/, key)
    assert.match(h.body, /stored\.is_opportunity \? !mayGiveDeal\(viewer, stored\) : !\(await hasFullAdmin\(authResult\.session\)\)/, key)
    assert.doesNotMatch(h.body, /ownsRecord\(|assigned_to/, key)
  }
})

test("ownsRecord matches the caller by email or roster name, in any owner field, ignoring case", () => {
  const me = { email: "staffer@workspace.test", rosterName: "Sam Staffer" }
  assert.equal(ownsRecord(me, "STAFFER@workspace.test"), true)
  assert.equal(ownsRecord(me, "Someone", ["Other", " sam staffer "]), true)
  assert.equal(ownsRecord(me, "Someone", undefined, null, ["Other"]), false)
  assert.equal(ownsRecord({ email: "", rosterName: "" }, ""), false)
  // No roster name of their own: the address alone.
  const unnamed = { email: "staffer@workspace.test", rosterName: null }
  assert.equal(ownsRecord(unnamed, "Sam Staffer", [null, ""]), false)
  assert.equal(ownsRecord(unnamed, "Someone", ["staffer@workspace.test"]), true)
})

test("changesAny ignores an owner field sent back unchanged", () => {
  const task = { assigned_to: "Sam", secondary_assigned_to: ["A"], created_by: "Sam" }
  assert.equal(changesAny(task, { assigned_to: "Sam", secondary_assigned_to: ["A"], title: "x" }, ["assigned_to", "secondary_assigned_to"]), false)
  assert.equal(changesAny(task, { assigned_to: "Pat" }, ["assigned_to"]), true)
  assert.equal(changesAny(task, { title: "x" }, ["assigned_to"]), false)
})

/**
 * TSK-114 (design G). The founder-only handlers, pinned. Each calls requireFounder (lib/founder-guard.ts), and no
 * other handler does, so a later edit cannot quietly widen one to requireFullAdmin, and a new founder-only path joins
 * this list in a pull request the founder reviews.
 */
const FOUNDER_ONLY = [
  "agent/controls GET", "agent/controls POST", "agent/poli POST", "agent/scout GET",
  // The Scout drawer: his proposal, read and decided by him alone (V1 item 5, slice 2).
  "agent/scout/[id] GET", "agent/scout/[id] POST", "agent/skills/pin DELETE",
  "agent/skills/pin GET", "agent/skills/pin POST", "agent/step-up GET", "agent/step-up POST", "ask/send POST",
  "core/cleanup GET", "core/cleanup/[runId]/add POST", "core/cleanup/[runId]/move POST", "core/cleanup/[runId]/undo POST",
  "core/cleanup/add-plan POST", "core/cleanup/plan POST",
  // Taking the phone's personal details out of the CRM (his rule of 2026-12-28).
  "core/contact-trim GET", "core/contact-trim POST",
  // Taking the phone's contacts back out of the CRM, for good (TSK-217).
  "core/phone-contacts-unwind GET", "core/phone-contacts-unwind POST",
  // A brand's yearly goal is the company's (TSK-179).
  "crm/brand-goals GET", "crm/brand-goals PATCH",
  "engine/exam GET", "engine/exam POST",
  "finance GET", "finance/quickbooks/callback GET", "finance/quickbooks/connect GET",
  "finance/quickbooks/disconnect POST", "pilot-migration POST",
  "refs/backfill-plan GET", "review GET",
  "review/[id] PATCH", "review/[id] POST", "review/[id]/send POST", "review/dismiss POST", "review/waiting GET",
]

test("the founder-only handlers are exactly FOUNDER_ONLY, and each awaits requireFounder", () => {
  const calling = ALL.filter((h) => h.body !== null && /\brequireFounder\s*\(/.test(h.body)).map((h) => h.key).sort()
  assert.deepEqual(calling, [...FOUNDER_ONLY].sort(), "a founder-only handler was added or widened: update FOUNDER_ONLY")
  const byKey = new Map(ALL.map((h) => [h.key, h]))
  for (const key of FOUNDER_ONLY) assert.match(byKey.get(key)?.body ?? "", /\bawait\s+requireFounder\(/, key)
})

/**
 * TSK-114 (H8). The founder step-up on his own routes: each handler that loosens, spends, sends or connects money also
 * calls requireFounderStepUp with its action (lib/founder-step-up.ts STEP_UP), and no other handler does. A stop and every
 * tightening on the Agents switch are decided before the step-up, so a safety stop never waits on Touch ID.
 */
const STEP_UP_ROUTES: Record<string, string> = {
  "agent/controls POST": "agents-loosen",
  "agent/skills/pin POST": "skill-pin",
  "agent/skills/pin DELETE": "skill-pin",
  "engine/exam POST": "exam-spend",
  "finance/quickbooks/connect GET": "quickbooks-connect",
  "review/[id] POST": "send",
  "review/[id]/send POST": "send",
  "ask/send POST": "send",
  "core/phone-contacts-unwind POST": "contacts-delete",
}

test("the step-up handlers are exactly STEP_UP_ROUTES, each with its action, and Stop all comes before it", () => {
  const calling = ALL.filter((h) => h.body !== null && /\brequireFounderStepUp\s*\(/.test(h.body)).map((h) => h.key).sort()
  assert.deepEqual(calling, Object.keys(STEP_UP_ROUTES).sort(), "a step-up handler was added or removed: update STEP_UP_ROUTES")
  const byKey = new Map(ALL.map((h) => [h.key, h]))
  for (const [key, action] of Object.entries(STEP_UP_ROUTES)) {
    assert.ok(byKey.get(key)?.body?.includes(`await requireFounderStepUp("${action}"`), `${key} steps up for ${action}`)
    assert.ok(STEP_UP.has(action as StepUpAction), `${action} is in STEP_UP`)
  }
  const controls = byKey.get("agent/controls POST")!.body!
  assert.ok(controls.indexOf('body.action === "stop"') < controls.indexOf("requireFounderStepUp("), "Stop all is decided before the step-up")
  assert.match(controls, /controlsChangeLoosens\(before, change\)/, "only a loosening change steps up")
  const review = byKey.get("review/[id] POST")!.body!
  assert.match(review, /if \(decision === "approved"\) \{\s*const step = await requireFounderStepUp\("send"/, "a rejection stays one click")
})

/**
 * The founder's own step-up on routes other people also use (founder, 2026-12-30, "only mine"): changing admin access,
 * sending email, publishing. Each calls requireStepUpIfFounder with its action and the session its own gate admitted.
 * None may call requireFounder or requireFounderStepUp, which answer 403 to everyone else.
 * founder-touch-id-actions.test.ts runs these handlers and shows who is asked and who is not.
 */
const STEP_UP_IF_FOUNDER: Record<string, StepUpAction> = {
  "team-members POST": "team-access",
  "team-members PATCH": "team-access",
  "team-members DELETE": "team-access",
  "leads/[id]/send-outreach POST": "send",
  "leads/[id]/sequence POST": "send",
  "contact-forms/[id]/reply POST": "send",
  "brands/[id]/shares POST": "send",
  "content/rows/[rowId] POST": "publish",
  "crm/content-posts/[id]/owned-meta POST": "publish",
}

test("the handlers that ask only the founder are exactly STEP_UP_IF_FOUNDER, and none of them shuts anyone else out", () => {
  const calling = ALL.filter((h) => h.body !== null && /\brequireStepUpIfFounder\s*\(/.test(h.body)).map((h) => h.key).sort()
  assert.deepEqual(calling, Object.keys(STEP_UP_IF_FOUNDER).sort(), "a handler was added or removed: update STEP_UP_IF_FOUNDER")
  const byKey = new Map(ALL.map((h) => [h.key, h.body ?? ""]))
  for (const [key, action] of Object.entries(STEP_UP_IF_FOUNDER)) {
    const body = byKey.get(key)!
    assert.equal(body.match(/requireStepUpIfFounder\s*\(/g)!.length, 1, key)
    assert.match(body, new RegExp(`await requireStepUpIfFounder\\("${action}",\\s*"[^"]+",\\s*(auth|authResult)\\.session\\)`), `${key}: its action, and the session its own gate admitted`)
    assert.match(body, /error:\s*step\.error,\s*stepUp:\s*step\.stepUp/, `${key}: the answer the page retries on`)
    assert.ok(STEP_UP.has(action), `${action} is in STEP_UP`)
    assert.doesNotMatch(body, /\b(requireFounder|requireFounderStepUp|founderContext)\s*\(/, `${key}: everyone else keeps the gate they have`)
  }
  assert.match(byKey.get("team-members PATCH")!, /if \(teamEditNeedsStepUp\(\{ signOutEverywhere, role, email, isActive \}\)\) \{\s*const step = await requireStepUpIfFounder/)
  assert.match(byKey.get("leads/[id]/sequence POST")!, /if \(action === "enroll" \|\| action === "resume"\) \{\s*const step = await requireStepUpIfFounder/)
  assert.match(byKey.get("content/rows/[rowId] POST")!, /if \(body\.action === "publish"\) \{\s*const step = await requireStepUpIfFounder/)
  assert.match(byKey.get("crm/content-posts/[id]/owned-meta POST")!, /if\(body\.action==="execute" \|\| body\.action==="recover-facebook"\) \{\s*const step=await requireStepUpIfFounder/)
})

/**
 * Nothing new sends, posts or edits the roster without asking him. Mail leaves only through lib/resend.ts and a post only
 * through lib/instagram-publishing.ts, so an admin route whose imports reach either one, at any depth, either has a
 * step-up gate or is listed here with why it needs none. Reaching a module is not calling it: most of these load it for
 * something else.
 */
const REACHES_A_SENDER_UNGATED: Record<string, string> = {
  ask: "reads the drafts waiting (readWaiting); Ask sends only through ask/send, which steps up",
  "ask/confirm": "as ask: CRM writes the person confirmed, no send",
  "ask/undo": "as ask: takes back a CRM write, no send",
  "agent/controls": "the Agents switch; loosening it steps up in the same handler",
  "agent/scout": "reads the scout's runs; no send",
  "agent/scout/[id]": "his decision on a proposal; no send",
  review: "reads the drafts and the switch; no send",
  "review/dismiss": "closes an arrival with no reply; no send",
  "review/waiting": "reads the drafts waiting; no send",
  "crm/tasks": "loads the assistants' tool catalog for a hand-over; no send",
  "crm/cohort-tasks": "a notice to 434's own team",
  "crm/content-posts": "the approval notice to 434's own team",
  "crm/content-posts/[id]/decision": "a notice to a teammate; approving posts nothing until scheduled publishing, when it joins the gate",
  "crm/notifications": "assignment and comment notices to teammates only (lib/notifications.ts drops every other address)",
  "content/create-run": "exports designs from Canva into Review; posts nothing",
  "content/media-canva": "exports a design from Canva; posts nothing",
  "content-pipeline/drafts/[id]": "writes drafts into Review and tells the team; posts nothing",
  "content-pipeline/generate": "writes drafts into Review and tells the team; posts nothing",
  "content-pipeline/run": "writes drafts into Review and tells the team; posts nothing",
  "owned-meta/canva/callback": "connects Canva; posts nothing",
  "owned-meta/canva/connect": "connects Canva; posts nothing",
}
/** The calls that send or post, in a handler's own body. Each comes after a step-up gate. */
const SENDS_OR_POSTS = /\.(?:emails|batch)\.send\(|\b(?:runSequenceStep|sendBrandShare|sendApproval|sendFromCard|executeOwnedMeta)\(/
const STEP_UP_CALL = /\bawait\s+(?:requireStepUpIfFounder|requireFounderStepUp)\(/

/** The modules a file loads at run time: imports and re-exports (not types) and dynamic import(). */
function loads(file: string): string[] {
  const src = readFileSync(file, "utf8")
  const specs = [
    ...[...src.matchAll(/^\s*(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+["']([^"']+)["']/gm)].filter((m) => !m[1]).map((m) => m[2]),
    ...[...src.matchAll(/^\s*import\s+["']([^"']+)["']/gm)].map((m) => m[1]),
    ...[...src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]),
  ]
  return specs.flatMap((spec) => {
    if (spec === "resend") return [join(ROOT, "lib", "resend.ts")]
    const base = spec.startsWith("@/") ? join(ROOT, spec.slice(2)) : spec.startsWith(".") ? join(file, "..", spec) : null
    const hit = base && [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((p) => existsSync(p) && statSync(p).isFile())
    return hit ? [hit] : []
  })
}
const loadsOf = new Map<string, string[]>()
function reachesSender(file: string): boolean {
  const out = [join(ROOT, "lib", "resend.ts"), join(ROOT, "lib", "instagram-publishing.ts")]
  const seen = new Set([file])
  for (const f of seen) {
    if (out.includes(f)) return true
    if (!loadsOf.has(f)) loadsOf.set(f, loads(f))
    for (const next of loadsOf.get(f)!) seen.add(next)
  }
  return false
}

test("an admin route that can send or post asks the founder first, or says why it need not", () => {
  const gated = new Set([...Object.keys(STEP_UP_IF_FOUNDER), ...Object.keys(STEP_UP_ROUTES)].map((k) => k.slice(0, k.lastIndexOf(" "))))
  const reaching = files(API, /^route\.(ts|tsx)$/).filter(reachesSender).map((f) => relative(API, f).split(sep).slice(0, -1).join("/"))
  assert.ok(reaching.includes("leads/[id]/send-outreach") && reaching.includes("content/rows/[rowId]"), "the scan finds a sender and a publisher")
  const unexplained = reaching.filter((r) => !gated.has(r) && !(r in REACHES_A_SENDER_UNGATED))
  assert.deepEqual(unexplained, [], "call requireStepUpIfFounder before it sends or posts, or list the route in REACHES_A_SENDER_UNGATED with a reason")
  const stale = Object.keys(REACHES_A_SENDER_UNGATED).filter((r) => !reaching.includes(r))
  assert.deepEqual(stale, [], "no longer reaches a sender: remove the entry")
  for (const [route, why] of Object.entries(REACHES_A_SENDER_UNGATED)) assert.ok(why.length > 10, `${route}: give a reason`)

  const calls = ALL.filter((h) => SENDS_OR_POSTS.test(h.body ?? ""))
  assert.ok(calls.length >= 8, `only ${calls.length} handlers send or post in their own body`)
  const early = calls.filter((h) => { const gate = h.body!.search(STEP_UP_CALL); return gate < 0 || gate > h.body!.search(SENDS_OR_POSTS) }).map((h) => h.key)
  assert.deepEqual(early, [], "sends or posts before the step-up gate, or without one")
})

/** Handlers that write to the roster without the gate, each with what they cannot change. */
const ROSTER_WRITES_UNGATED: Record<string, string> = {
  "profile PATCH": "the caller's own name and picture; never a role, a permission, an address or the active state",
}

test("an admin handler that writes to the roster asks the founder first, or says why it need not", () => {
  const writes = files(API, /^route\.(ts|tsx)$/).flatMap((file) => {
    if (!/["'`]crm_team_members["'`]|CRM_COLLECTIONS\.TEAM_MEMBERS/.test(readFileSync(file, "utf8"))) return []
    const route = relative(API, file).split(sep).slice(0, -1).join("/")
    return ALL.filter((h) => h.key.startsWith(`${route} `) && /\.(add|set|create|update|delete)\(/.test(h.body ?? "")).map((h) => h.key)
  })
  assert.deepEqual(writes.filter((k) => !(k in STEP_UP_IF_FOUNDER)).sort(), Object.keys(ROSTER_WRITES_UNGATED).sort(), "call requireStepUpIfFounder, or list the handler in ROSTER_WRITES_UNGATED with a reason")
  const profile = ALL.find((h) => h.key === "profile PATCH")!.body!
  assert.match(profile, /const \{ name, picture \} = body/, "the profile takes a name and a picture and nothing else")
})

/**
 * TSK-114 (design G). The guard comes first: a handler's first `await` is its role guard, before it reads the body,
 * the route params or a store (the admin-api-route skill's rule). A handler that reads first answers, or does work,
 * for a caller it has not yet checked. GUARD_NOT_FIRST is the exact list of exceptions, each with its reason.
 */
const GUARD_NAMES = [...STRONG.source.match(/\(([^)]*)\)/)![1].split("|"), "requireAdmin", "getSession",
  "getSessionWithExpiry", "requireAuth"]
const GUARD_NOT_FIRST: Record<string, string> = {
  "content/media-upload POST":
    "reads the upload body first: Blob's upload-completed callback carries no session and handleUpload verifies its " +
    "signature; only the client-token request is gated, by requireContentRunner",
  "crm/content-posts/[id]/owned-meta GET": "its first await is its local authorize(): getSession and the publishing role",
  "crm/content-posts/[id]/owned-meta POST": "its first await is its local authorize(): getSession and the publishing role",
  "owned-meta/canva/connect GET": CANVA,
  "owned-meta/canva/callback GET": CANVA,
}
const firstAwait = (body: string) => /\bawait\s+([\w.]+)/.exec(body)?.[1] ?? "(none)"

test("every admin handler awaits its guard first", () => {
  const late = ALL.filter((h) => h.body !== null && !GUARD_NAMES.includes(firstAwait(h.body)) && !(h.key in GUARD_NOT_FIRST))
    .map((h) => `${h.key} (first awaits ${firstAwait(h.body!)})`)
  assert.deepEqual(late, [], "await the role guard before anything else, or list the handler in GUARD_NOT_FIRST with a reason")
})

test("every GUARD_NOT_FIRST entry is a live handler that still needs its exception", () => {
  const byKey = new Map(ALL.map((h) => [h.key, h]))
  for (const [key, reason] of Object.entries(GUARD_NOT_FIRST)) {
    const h = byKey.get(key)
    assert.ok(h?.body, `${key}: no such handler; remove the entry`)
    assert.ok(!GUARD_NAMES.includes(firstAwait(h.body)), `${key}: now awaits its guard first; remove the entry`)
    assert.ok(reason.length > 10, `${key}: give a reason`)
  }
})

test("page roles: longest path wins, super admin opens everything but founder pages", () => {
  assert.deepEqual(adminPageRoles("/admin/feed-form"), ["full_admin", "intern"])
  assert.deepEqual(adminPageRoles("/admin/feed-form/preview/abc"), ["full_admin"])
  assert.deepEqual(adminPageRoles("/admin/analytics-web"), ["full_admin", "intern"])
  assert.equal(canOpenAdminPage("crm_only", "/admin/blog"), false)
  assert.equal(canOpenAdminPage("crm_only", "/admin/leads"), true)
  assert.equal(canOpenAdminPage("crm_only", "/admin/leads/import-partner-list"), true)
  assert.equal(canOpenAdminPage("intern", "/admin/leads/import-partner-list"), false)
  assert.equal(canOpenAdminPage("crm_super_admin", "/admin/opportunities/settings"), true)
  assert.equal(canOpenAdminPage("full_admin", "/admin/opportunities/settings"), false)
  assert.equal(canOpenAdminPage("crm_super_admin", "/admin/finance"), false)
  assert.equal(canOpenAdminPage("crm_super_admin", "/elsewhere"), false)
})

test("every page narrower than all roles has a server gate in its folder's layout", () => {
  for (const [path, roles] of Object.entries(ADMIN_PAGE_ROLES)) {
    if (path === "/admin") continue
    const dir = join(ROOT, "app", ...path.split("/").filter(Boolean))
    if (roles === "founder") {
      const page = readFileSync(join(dir, "page.tsx"), "utf8")
      const proxy = readFileSync(join(ROOT, "proxy.ts"), "utf8")
      assert.ok(/founderPageAccess\(/.test(page) || proxy.includes(path), `${path}: founder page without the founder guard`)
      continue
    }
    const layout = join(dir, "layout.tsx")
    assert.ok(existsSync(layout), `${path}: no layout.tsx with gateAdminPage`)
    assert.ok(readFileSync(layout, "utf8").includes(`gateAdminPage("${path}")`), `${path}: layout does not call gateAdminPage("${path}")`)
  }
})

test("every page's AdminRoleGuard roles match the shared table", () => {
  for (const file of files(PAGES, /^page\.tsx$/)) {
    const route = "/" + relative(join(ROOT, "app"), file).split(sep).slice(0, -1).join("/")
    const src = readFileSync(file, "utf8")
    for (const m of src.matchAll(/allowedRoles=\{\[([^\]]*)\]\}|useAdminAccess\(\[([^\]]*)\]\)/g)) {
      const listed = (m[1] ?? m[2]).split(",").map((s) => s.trim().replace(/["']/g, "")).filter(Boolean).sort()
      const expected = [...(adminPageRoles(route) ?? [])].sort()
      assert.deepEqual(listed, expected, `${route}: AdminRoleGuard lists ${listed.join(", ")}, the table says ${expected.join(", ")}`)
    }
  }
})

/**
 * Admin access outside app/api/admin. The blog API serves the public site (published posts, no session) and the
 * /admin/blog editor (drafts and writes). Its admin paths follow the role matrix with requireFullAdmin, the same roles
 * as the /admin/blog page gate, not a workspace-domain check that ignores the roster role.
 */
const ADMIN_OUTSIDE_API: Record<string, string[]> = {
  "app/api/blog/route.ts": ["GET", "POST"],
  "app/api/blog/[slug]/route.ts": ["GET", "PATCH", "DELETE"],
}

test("the blog API's admin paths call requireFullAdmin and nothing weaker", () => {
  for (const [file, methods] of Object.entries(ADMIN_OUTSIDE_API)) {
    const src = readFileSync(join(ROOT, file), "utf8")
    for (const method of methods) {
      const at = src.search(new RegExp(`export\\s+async\\s+function\\s+${method}\\s*\\(`))
      assert.ok(at >= 0, `${file} ${method}: not found`)
      assert.ok(/\brequireFullAdmin\s*\(/.test(bodyFrom(src, at)), `${file} ${method}: admin path without requireFullAdmin`)
    }
    assert.ok(!/\b(isWorkspaceEmail|getSession|requireAdmin)\s*\(/.test(src), `${file}: a guard weaker than requireFullAdmin`)
  }
  assert.deepEqual(adminPageRoles("/admin/blog"), ["full_admin"], "/admin/blog: the page's roles changed; recheck the API")
})

/**
 * Every handler under app/api outside app/api/admin that is not on a narrowing guard (STRONG), with what admits a caller
 * and the call in the handler (or, for a handler exported by name, in the file) that must still be there. `guard: null`
 * is public on purpose and says why. Keys are the route's folder under app/api, then the method.
 */
type Outside = { guard: RegExp | null; why: string }
const PLAIN_ADMIN = (why: string): Outside => ({ guard: PLAIN_GUARD, why })
const CRON: Outside = { guard: /\b(runCronJob|authorizeCronRequest)\(/, why: "a Vercel cron: CRON_SECRET (lib/cron-auth.ts)" }
const HUMAN: Outside = { guard: /\brequireHumanRequest\b/, why: "a public form: the bot check (lib/botid-guard.ts)" }
const OUTSIDE: Record<string, Outside> = {
  "434/mcp GET": { guard: /\bverifyConnectorToken\(/, why: "the 434 connector: an Auth0 token, the caller map and the roster" },
  "434/mcp POST": { guard: /\bverifyConnectorToken\(/, why: "the 434 connector: an Auth0 token, the caller map and the roster" },
  "434/oauth-protected-resource GET": { guard: null, why: "public OAuth metadata (RFC 9728); names the issuer, no data" },
  "434/oauth-protected-resource OPTIONS": { guard: null, why: "CORS preflight for the OAuth metadata" },
  "owned-meta/mcp GET": { guard: /\bverifyConnectorToken\(/, why: "the publisher connector: an Auth0 token and the roster" },
  "owned-meta/mcp POST": { guard: /\bverifyConnectorToken\(/, why: "the publisher connector: an Auth0 token and the roster" },
  "owned-meta/oauth-protected-resource GET": { guard: null, why: "public OAuth metadata (RFC 9728); names the issuer, no data" },
  "owned-meta/oauth-protected-resource OPTIONS": { guard: null, why: "CORS preflight for the OAuth metadata" },
  "sor/mcp GET": { guard: /\bverifyToken\b/, why: "the system-of-record MCP: a bearer token mapped to a scope" },
  "sor/mcp POST": { guard: /\bverifyToken\b/, why: "the system-of-record MCP: a bearer token mapped to a scope" },
  "analytics GET": PLAIN_ADMIN(READ),
  "analytics/snapshot GET": PLAIN_ADMIN(READ),
  "instagram/ampd GET": PLAIN_ADMIN(READ),
  "instagram/milcity GET": PLAIN_ADMIN(READ),
  "instagram/portfolio GET": PLAIN_ADMIN(READ),
  "instagram/snapshot GET": PLAIN_ADMIN(READ),
  "instagram/txmx GET": PLAIN_ADMIN(READ),
  "instagram/vemos GET": PLAIN_ADMIN(READ),
  "mailchimp GET": PLAIN_ADMIN(READ),
  "feed-submit GET": PLAIN_ADMIN(READ),
  "parse-event POST": PLAIN_ADMIN("reads a public event page into the event form; writes nothing, no paid call"),
  "upload POST": PLAIN_ADMIN("a file upload for a record the caller is creating or editing (F7 create and edit)"),
  "upload/crm POST": PLAIN_ADMIN("a file upload for a record the caller is creating or editing (F7 create and edit)"),
  "auth/callback/google GET": { guard: /\bauthorizeAdminSignIn\(/, why: "sign-in: Google's answer, then the roster" },
  "auth/signin/firebase POST": { guard: /\bauthorizeAdminSignIn\(/, why: "sign-in: a Firebase token, then the roster" },
  "auth/signin/google GET": { guard: null, why: "starts Google sign-in; the callback decides" },
  "auth/signout POST": { guard: null, why: "ends the caller's own session" },
  "travel/[project]/[traveler] GET": { guard: /\bgetTravelAccess\(/, why: "the travel portal: staff or a provisioned viewer" },
  "travel/auth/signin POST": { guard: /\bauthorizeTravelViewer\(/, why: "travel sign-in: a Firebase token, then travel_access" },
  "travel/auth/signout POST": { guard: null, why: "ends the caller's own travel session" },
  "brand-profiles/backups GET": { guard: /\bserveBackups\(/, why: "its own read token, BRAND_PROFILE_BACKUP_READ_TOKEN" },
  "public/feed GET": { guard: /\brequireSecret\(/, why: "FEED_API_SECRET for the partner sites" },
  "public/feed OPTIONS": { guard: null, why: "CORS preflight for the public feed" },
  "public/contact-form OPTIONS": { guard: null, why: "CORS preflight for the public form" },
  "public/email-signup OPTIONS": { guard: null, why: "CORS preflight for the public form" },
  "public/painpoint-intake OPTIONS": { guard: null, why: "CORS preflight for the public form" },
  "unsubscribe GET": { guard: /\bverifyUnsubscribe\(email, token\)/, why: "a signed unsubscribe token; it only shows the confirm page (TSK-83 L1)" },
  "unsubscribe POST": { guard: /\bunsubscribe\(email, token\)/, why: "a signed unsubscribe token (lib/unsubscribe-token.ts)" },
  "webhooks/mailchimp GET": { guard: /\bauthorize\(req\)/, why: "the webhook secret, compared in constant time" },
  "webhooks/mailchimp POST": { guard: /\bauthorize\(req\)/, why: "the webhook secret, compared in constant time" },
  "webhooks/resend POST": { guard: /\.verify\(/, why: "the Resend (svix) signature" },
  "webhooks/resend-inbound POST": { guard: /\.verify\(/, why: "the Resend (svix) signature" },
  "slack/events POST": { guard: /\bhandleSlackRequest\(/, why: "the Slack signing secret, timestamp and workspace" },
  "cron-health GET": { guard: null, why: "read-only cron health for the GitHub watchdog; no record data" },
  "dictionary GET": { guard: null, why: "the public site's dictionary" },
  "download-impact-report GET": { guard: null, why: "a public report download" },
  "og GET": { guard: null, why: "a public social card image" },
  "og/blog-index GET": { guard: null, why: "a public social card image" },
  "og/blog/[slug] GET": { guard: null, why: "a public social card image" },
  "public/merchant-feed GET": { guard: null, why: "the Merchant Center feed: what the shop pages already show" },
  "search GET": { guard: null, why: "the public shop search" },
  "cron/agent-sweep GET": CRON, "cron/company-lookup GET": CRON, "cron/content-exceptions GET": CRON,
  "cron/content-pipeline GET": CRON, "cron/cron-watchdog GET": CRON, "cron/feed-publish GET": CRON,
  "cron/ga4-snapshot GET": CRON, "cron/google-contacts-sync GET": CRON, "cron/instagram-snapshot GET": CRON,
  "cron/mailchimp-push GET": CRON, "cron/mailchimp-sync GET": CRON,
  "cron/outreach-sequence GET": CRON, "cron/owned-meta-continue GET": CRON,
  "cron/skill-scout GET": CRON, "cron/story-list GET": CRON, "cron/weekly-digest GET": CRON,
  "contact-form POST": HUMAN, "newsletter POST": HUMAN,
  "public/contact-form POST": HUMAN, "public/email-signup POST": HUMAN, "public/painpoint-intake POST": HUMAN,
  "sdoh-impact-report POST": HUMAN, "sdoh-newsletter POST": HUMAN, "thefeed-newsletter POST": HUMAN,
  "txmx-newsletter POST": HUMAN,
}

type OutsideHandler = Handler & { file: string }
function outsideHandlers(): OutsideHandler[] {
  const out: OutsideHandler[] = []
  for (const file of files(API_ROOT, /^route\.(ts|tsx)$/)) {
    const rel = relative(API_ROOT, file).split(sep)
    if (rel[0] === "admin") continue
    const route = rel.slice(0, -1).join("/") || "."
    const src = readFileSync(file, "utf8")
    const fn = new RegExp(`export\\s+(?:async\\s+)?function\\s+(${METHODS})\\s*\\(`, "g")
    for (let m; (m = fn.exec(src)); ) out.push({ key: `${route} ${m[1]}`, body: bodyFrom(src, m.index), file: src })
    const other = new RegExp(`export\\s+(?:const|let|var)\\s+(${METHODS})\\b`, "g")
    for (let m; (m = other.exec(src)); ) out.push({ key: `${route} ${m[1]}`, body: null, file: src })
    for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) {
      for (const part of m[1].split(",")) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim() ?? ""
        if (new RegExp(`^(${METHODS})$`).test(name)) out.push({ key: `${route} ${name}`, body: null, file: src })
      }
    }
  }
  return out
}

const OUTSIDE_ALL = outsideHandlers()

test("the scan finds the API outside app/api/admin", () => {
  assert.ok(OUTSIDE_ALL.length > 60, `only ${OUTSIDE_ALL.length} handlers found`)
  assert.ok(OUTSIDE_ALL.some((h) => h.key === "feed-submit POST"), "feed-submit POST not found")
})

test("every handler outside app/api/admin makes an explicit choice: a narrowing guard, or a reasoned OUTSIDE entry", () => {
  const unexplained = OUTSIDE_ALL.filter((h) => !isStrong(h) && !(h.key in OUTSIDE)).map((h) =>
    `${h.key}${h.body !== null && PLAIN_GUARD.test(h.body) ? " (plain session: every role)" : ""}`,
  )
  assert.deepEqual(unexplained, [], "add a role guard (lib/admin-roles.ts), or list the handler in OUTSIDE with a reason")
})

test("every OUTSIDE entry is a live handler, not on a narrowing guard, that still makes the call it names", () => {
  const byKey = new Map(OUTSIDE_ALL.map((h) => [h.key, h]))
  for (const [key, entry] of Object.entries(OUTSIDE)) {
    const h = byKey.get(key)
    assert.ok(h, `${key}: no such handler; remove the entry`)
    assert.ok(!isStrong(h), `${key}: now on a narrowing guard; remove the entry`)
    assert.ok(entry.why.length > 10, `${key}: give a reason`)
    if (entry.guard) assert.match(h.body ?? h.file, entry.guard, `${key}: no longer calls ${entry.guard}`)
    else assert.ok(!(h.body !== null && PLAIN_GUARD.test(h.body)), `${key}: listed as public but reads the admin session`)
  }
})

test("the Feed's writes are full admin only: POST, PATCH and DELETE on /api/feed-submit (H2)", () => {
  const byKey = new Map(OUTSIDE_ALL.map((h) => [h.key, h]))
  for (const method of ["POST", "PATCH", "DELETE"]) {
    const h = byKey.get(`feed-submit ${method}`)
    assert.ok(h?.body, `feed-submit ${method}: not found`)
    assert.match(h.body, /\bawait\s+requireFullAdmin\(\)/, `feed-submit ${method}`)
    assert.doesNotMatch(h.body, /\bgetSession\(\)/, `feed-submit ${method}: still on a plain session`)
  }
})

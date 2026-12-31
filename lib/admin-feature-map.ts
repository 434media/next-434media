import { ADMIN_PAGE_ROLES, adminPageKey } from "./admin-roles"
import type { AdminRole } from "./session-cookie"

/**
 * The admin feature map (TSK-86; the five-step plan, step 3). Every admin page and every admin API route belongs to
 * exactly one area. Each area says which actions are narrower than opening it, what a person does there, and how the
 * staging walkthrough (e2e/walkthrough) covers it.
 *
 * It restates no access rule. Who may open a page is read from ADMIN_PAGE_ROLES (lib/admin-roles.ts) by pageRolesOf.
 * Each action's `gate` names the guard that decides it; lib/__tests__/admin-route-roles.test.ts pins those guards.
 *
 * lib/__tests__/admin-feature-map.test.ts fails when a page or an API route is in no area, when an area names a page,
 * route or folder that is gone, when two areas claim the same thing, and when an area has neither a walkthrough journey
 * nor a written reason for having none. docs/admin-feature-map.md is generated from this file
 * (`tsx scripts/admin-feature-map.ts --write`), and the same test fails when it is out of date.
 */

export type ActionKind = "read" | "create" | "edit" | "delete" | "send" | "publish" | "paid" | "founder"

export interface ActionGate {
  action: string
  /** The guard or rule that decides it, as the code names it. */
  gate: string
  kind: ActionKind
}

export interface AdminArea {
  id: string
  label: string
  /** The sidebar group it sits in ("Pinned", "Pipeline", …), or null when no sidebar link leads to it. */
  sidebar: string | null
  /** App-router page paths, dynamic segments as written ("/admin/deck/[id]"). The first is the area's main page. */
  pages: string[]
  /** Pages that only redirect into this area. */
  redirects: string[]
  /**
   * Route folders under app/api/admin. A folder covers itself and everything below it, and a route belongs to the area
   * with the longest folder that covers it ("crm/tasks" wins over "crm" for crm/tasks/delete-team).
   */
  api: string[]
  /** Routes outside app/api/admin that the area's pages call, as folders under app/api. Listed, not required. */
  publicApi: string[]
  actions: ActionGate[]
  userTasks: string[]
  /** The walkthrough journey's id (e2e/walkthrough/<id>.spec.ts), or why the area is not walked. */
  journey: { id: string } | { notWalked: string }
}

const ALL = "requireAdmin: every role (admin-route-roles.test.ts, PLAIN)"
const FULL = "requireFullAdmin: full admins and super admins"
const SUPER = "requireSuperAdmin: super admins"
const FOUNDER = "requireFounder: the founder's own addresses (lib/founder-guard.ts)"
const SEND = "requireSendCapable: full admins and super admins"
/** Added to a gate other people also pass: only the founder's own session is asked (lib/founder-step-up-server.ts). */
const HIS_STEP_UP = "; the founder's own session also confirms with Touch ID (requireStepUpIfFounder)"
const CONTENT = "requireContentRunner / canRunContent: the content permission"
const STAFF = "requireStaff: full admins and crm_only"
const OWN = "ownsRecord (lib/admin-roles.ts): crm_only and interns only their own; full admins any"

export const ADMIN_AREAS: readonly AdminArea[] = [
  {
    id: "todo",
    label: "To do",
    sidebar: "Pinned",
    pages: ["/admin/todo"],
    redirects: ["/admin", "/admin/review"],
    api: ["todo", "crm/tasks", "review", "crm/migrate-tasks", "pilot-migration", "refs"],
    publicApi: [],
    actions: [
      { action: "Read my tasks and All tasks; open a task; comment", gate: ALL, kind: "read" },
      { action: "Create or edit a task", gate: ALL, kind: "edit" },
      { action: "Delete a task", gate: OWN, kind: "delete" },
      { action: "Delete a team's tasks in bulk", gate: FULL, kind: "delete" },
      { action: "Review an agent draft; approve and send it", gate: FOUNDER, kind: "send" },
      { action: "See or change the founder's own rows", gate: "lib/founder-rows.ts: the founder only", kind: "founder" },
      { action: "Run the task migration", gate: SUPER, kind: "edit" },
      { action: "Run the pilot migration; read the reference backfill plan", gate: FOUNDER, kind: "founder" },
    ],
    userTasks: ["Work my tasks and All tasks", "Open a task and comment on it", "Approve a saved reply draft (the founder)"],
    journey: { id: "todo" },
  },
  {
    id: "overview",
    label: "Overview",
    sidebar: "Pinned",
    pages: ["/admin/overview"],
    redirects: [],
    api: ["crm"],
    publicApi: [],
    actions: [{ action: "Read the pipeline summary", gate: ALL, kind: "read" }],
    userTasks: ["See the pipeline at a glance"],
    journey: { id: "overview" },
  },
  {
    id: "prospect",
    label: "Prospect",
    sidebar: "Pipeline",
    pages: ["/admin/prospect"],
    redirects: [],
    api: ["prospecting"],
    publicApi: [],
    actions: [
      { action: "Read the prospecting budget", gate: ALL, kind: "read" },
      { action: "Search, translate, reveal and approve candidates (Apollo credits; US-only cold gate)", gate: FULL, kind: "paid" },
    ],
    userTasks: ["Search in plain words", "Review scored candidates", "Approve them as leads"],
    journey: { id: "prospect" },
  },
  {
    id: "people",
    label: "People and Inbox",
    sidebar: "Pipeline",
    pages: ["/admin/people", "/admin/people/cleanup"],
    redirects: ["/admin/inbox"],
    api: ["core", "core/cleanup", "core/google-contacts", "contact-forms"],
    publicApi: [],
    actions: [
      { action: "Find, create and edit people and organizations; triage website arrivals; Lookup and restore", gate: ALL, kind: "edit" },
      { action: "Merge two people", gate: FULL, kind: "delete" },
      { action: "Reply to a contact form", gate: `${SEND}${HIS_STEP_UP}`, kind: "send" },
      { action: "The founder's personal contacts and the Google Contacts sync", gate: "requireContactsOwner: the founder", kind: "founder" },
      { action: "The Cleanup screen: plan, move and undo a run", gate: FOUNDER, kind: "founder" },
    ],
    userTasks: ["Find people and organizations", "Triage website arrivals", "Open Draft ready"],
    journey: { id: "people" },
  },
  {
    id: "leads",
    label: "Leads",
    sidebar: "Pipeline",
    pages: ["/admin/leads", "/admin/leads/import-partner-list"],
    redirects: [],
    api: ["leads", "followups"],
    publicApi: [],
    actions: [
      { action: "Read and edit leads; convert a lead; import a partner list (import page: full admins and crm_only)", gate: ALL, kind: "edit" },
      { action: "Delete a lead", gate: OWN, kind: "delete" },
      { action: "Promote a partner-list member to a lead", gate: "hasFullAdmin, in the route", kind: "create" },
      { action: "Research a lead; generate a draft (model credits)", gate: FULL, kind: "paid" },
      { action: "Send outreach; start or resume a sequence", gate: `${SEND}${HIS_STEP_UP}`, kind: "send" },
    ],
    userTasks: ["Work the scored queue", "Research a lead", "Draft outreach", "Import a partner list", "Promote a member"],
    journey: { id: "leads" },
  },
  {
    id: "opportunities",
    label: "Opportunities",
    sidebar: "Pipeline",
    pages: ["/admin/opportunities"],
    redirects: [],
    api: ["crm/opportunities", "crm/clients", "crm/tags"],
    publicApi: [],
    actions: [
      { action: "Create an opportunity", gate: ALL, kind: "edit" },
      { action: "See, edit and move an opportunity", gate: "maySeeDeal (lib/deal-owners.ts): the founder, whoever created it and whoever it is assigned to; for anyone else it is not there", kind: "edit" },
      { action: "Hand an opportunity on; delete it", gate: "mayGiveDeal (lib/deal-owners.ts): the founder, or whoever created it", kind: "delete" },
      { action: "See each brand's yearly goal", gate: FOUNDER, kind: "read" },
      { action: "Delete a client or a tag", gate: FULL, kind: "delete" },
    ],
    userTasks: ["Move your deals through stages", "Edit a deal and its owner"],
    journey: { id: "opportunities" },
  },
  {
    id: "kpis",
    label: "Funnel KPIs",
    sidebar: "Pipeline",
    pages: ["/admin/kpis"],
    redirects: [],
    api: ["kpis"],
    publicApi: [],
    actions: [{ action: "Read conversion, response time and lead quality", gate: ALL, kind: "read" }],
    userTasks: ["Read conversion, response time and lead quality"],
    journey: { id: "kpis" },
  },
  {
    id: "audiences",
    label: "Audiences",
    sidebar: "Marketing",
    pages: ["/admin/audiences"],
    redirects: ["/admin/more-human-than-human"],
    api: ["audiences", "email-signups", "email-lists-firestore", "event-registrations", "submissions", "mailchimp", "migrate-partner-leads-to-audience"],
    publicApi: [],
    actions: [
      { action: "Read cohorts, signups and partner lists; export", gate: ALL, kind: "read" },
      { action: "Record a consent source; delete a signup or member", gate: FULL, kind: "delete" },
      { action: "Push a tag to Mailchimp", gate: FULL, kind: "send" },
      { action: "Run the signup and partner-lead migrations", gate: FULL, kind: "edit" },
    ],
    userTasks: ["See cohorts and partner lists", "Export", "Push to Mailchimp"],
    journey: { id: "audiences" },
  },
  {
    id: "analytics",
    label: "Analytics",
    sidebar: "Marketing",
    pages: ["/admin/analytics", "/admin/analytics-web", "/admin/analytics-instagram", "/admin/analytics-portfolio"],
    redirects: [],
    api: ["analytics", "instagram"],
    publicApi: ["analytics", "instagram"],
    actions: [
      { action: "Read GA4, Search Console, Instagram and portfolio figures", gate: ALL, kind: "read" },
      { action: "Set goals; write annotations", gate: FULL, kind: "edit" },
    ],
    userTasks: ["Read GA4, Search Console, Instagram and portfolio figures"],
    journey: { id: "analytics" },
  },
  {
    id: "studio",
    label: "AI Studio",
    sidebar: "Create",
    pages: ["/admin/studio"],
    redirects: [],
    api: ["crm/assets", "crm/generate-asset"],
    publicApi: ["upload"],
    actions: [
      { action: "Browse and reuse library assets", gate: ALL, kind: "read" },
      { action: "Generate images and video (model credits, under the spend caps)", gate: FULL, kind: "paid" },
    ],
    userTasks: ["Generate images and video", "Reuse library assets"],
    journey: { id: "studio" },
  },
  {
    id: "blog",
    label: "Blog",
    sidebar: "Create",
    pages: ["/admin/blog", "/admin/blog/preview/[id]"],
    redirects: [],
    api: [],
    publicApi: ["blog"],
    actions: [{ action: "Write, preview and publish posts", gate: "the page gate (full admins); app/api/blog's own guard", kind: "publish" }],
    userTasks: ["Write, preview and publish posts"],
    journey: { id: "blog" },
  },
  {
    id: "deck",
    label: "Sales Deck",
    sidebar: "Create",
    pages: ["/admin/deck", "/admin/deck/[id]"],
    redirects: [],
    api: ["crm/decks"],
    publicApi: [],
    actions: [
      { action: "Build and present a deck", gate: ALL, kind: "edit" },
      { action: "Delete a deck", gate: FULL, kind: "delete" },
    ],
    userTasks: ["Build and present a deck"],
    journey: { id: "deck" },
  },
  {
    id: "calendar",
    label: "Calendar",
    sidebar: "Publish",
    pages: ["/admin/content"],
    redirects: [],
    api: ["content", "crm/content-posts", "content-pipeline", "owned-meta"],
    publicApi: [],
    actions: [
      { action: "Read the calendar; create and edit posts", gate: ALL, kind: "edit" },
      { action: "Approve, schedule, send back and mark posted", gate: CONTENT, kind: "publish" },
      { action: "Publish to an owned Meta page; connect Canva", gate: `canSend and the content permission${HIS_STEP_UP}; Canva: super admin, production only`, kind: "publish" },
      { action: "Generate and run the content pipeline", gate: SUPER, kind: "paid" },
    ],
    userTasks: ["Approve, then schedule, then mark posts as posted"],
    journey: { id: "calendar" },
  },
  {
    id: "brands",
    label: "Brands",
    sidebar: "Publish",
    pages: ["/admin/brands", "/admin/brands/[id]"],
    redirects: [],
    api: ["brands", "brand-profiles"],
    publicApi: [],
    actions: [
      { action: "Read a brand and its shares", gate: STAFF, kind: "read" },
      { action: "Share the brand book with a vendor", gate: `${SEND}${HIS_STEP_UP}`, kind: "send" },
      { action: "Edit a draft profile; publish or restore a version", gate: SUPER, kind: "publish" },
    ],
    userTasks: ["Read a brand", "Edit a draft profile", "Share the brand book"],
    journey: { id: "brands" },
  },
  {
    id: "feed",
    label: "Feed",
    sidebar: "Publish",
    pages: ["/admin/feed-form", "/admin/feed-form/preview/[id]"],
    redirects: [],
    api: [],
    publicApi: ["feed-submit"],
    actions: [{ action: "Draft, schedule and publish Feed items", gate: "the page gate; app/api/feed-submit's own guard", kind: "publish" }],
    userTasks: ["Draft, schedule and publish Feed items"],
    journey: { id: "feed" },
  },
  {
    id: "projects",
    label: "Projects",
    sidebar: "Workspace",
    pages: ["/admin/project-management", "/admin/project-management/events/new", "/admin/project-management/events/[id]", "/admin/project-management/events/[id]/edit"],
    redirects: [],
    api: ["project-management"],
    publicApi: [],
    actions: [{ action: "Plan production events", gate: FULL, kind: "edit" }],
    userTasks: ["Plan production events"],
    journey: { id: "projects" },
  },
  {
    id: "sops",
    label: "SOPs",
    sidebar: "Workspace",
    pages: ["/admin/sops"],
    redirects: [],
    api: ["sops"],
    publicApi: [],
    actions: [
      { action: "Read SOPs", gate: ALL, kind: "read" },
      { action: "Edit SOPs", gate: FULL, kind: "edit" },
    ],
    userTasks: ["Read and edit SOPs"],
    journey: { id: "sops" },
  },
  {
    id: "brand-book",
    label: "Brand book",
    sidebar: "Workspace",
    pages: ["/admin/brand"],
    redirects: [],
    api: [],
    publicApi: [],
    actions: [{ action: "View 434's brand book", gate: "the page gate", kind: "read" }],
    userTasks: ["View 434's brand book"],
    journey: { id: "brand-book" },
  },
  {
    id: "events",
    label: "Events",
    sidebar: null,
    pages: ["/admin/events"],
    redirects: [],
    api: ["events", "events-aims"],
    publicApi: ["parse-event"],
    actions: [
      { action: "Read events and their summary", gate: ALL, kind: "read" },
      { action: "Edit or delete an event", gate: FULL, kind: "edit" },
    ],
    userTasks: ["Manage public events"],
    journey: { id: "events" },
  },
  {
    id: "cohorts",
    label: "Cohorts and painpoints",
    sidebar: null,
    pages: ["/admin/cohorts", "/admin/cohorts/[id]", "/admin/painpoints"],
    redirects: [],
    api: ["crm/cohorts", "crm/cohort-tasks", "crm/painpoints", "crm/builders"],
    publicApi: [],
    actions: [
      { action: "Read the cohort board; create and edit cohort tasks; comment", gate: ALL, kind: "edit" },
      { action: "Change or delete someone else's cohort task", gate: OWN, kind: "delete" },
      { action: "Edit cohorts, builders and painpoints", gate: FULL, kind: "edit" },
    ],
    userTasks: ["Run the cohort board", "Log painpoints"],
    journey: { id: "cohorts" },
  },
  {
    id: "settings",
    label: "Settings",
    sidebar: "Footer",
    pages: ["/admin/opportunities/settings"],
    redirects: [],
    api: ["team-members", "crm/brand-goals"],
    publicApi: [],
    actions: [
      { action: "Read the team", gate: ALL, kind: "read" },
      { action: "Manage team members and roles", gate: `${SUPER}${HIS_STEP_UP}, except to deactivate, sign out everywhere or edit a profile`, kind: "edit" },
      { action: "Read and set the brand goals", gate: FOUNDER, kind: "edit" },
    ],
    userTasks: ["Manage team members and roles", "Set brand goals"],
    journey: { id: "settings" },
  },
  {
    id: "agents",
    label: "Agents",
    sidebar: "Footer",
    pages: ["/admin/agents"],
    redirects: [],
    api: ["agent", "engine"],
    publicApi: [],
    actions: [
      { action: "The kill switch, the agent ledger, exam reports, Polí, the skill scout and the step-up", gate: FOUNDER, kind: "founder" },
      { action: "Run the engine's live check (model credits)", gate: SUPER, kind: "paid" },
    ],
    userTasks: ["Kill switch", "Agent ledger", "Exam reports"],
    journey: { id: "agents" },
  },
  {
    id: "finance",
    label: "Finance",
    sidebar: "Footer",
    pages: ["/admin/finance"],
    redirects: [],
    api: ["finance"],
    publicApi: [],
    actions: [{ action: "Read QuickBooks figures; connect and disconnect QuickBooks", gate: `${FOUNDER}, with the step-up`, kind: "founder" }],
    userTasks: ["Read QuickBooks figures"],
    journey: { id: "finance" },
  },
  {
    id: "every-page",
    label: "On every page",
    sidebar: null,
    pages: [],
    redirects: [],
    api: ["ask", "profile", "crm/notifications"],
    publicApi: ["auth"],
    actions: [
      { action: "Ask a question; confirm or undo what Ask did", gate: "the person's own Ask permission and the Agents switch (lib/ask/policy.ts)", kind: "edit" },
      { action: "Send from Ask", gate: FOUNDER, kind: "send" },
      { action: "Edit my own profile; read my notifications", gate: "the caller's own records only", kind: "edit" },
      { action: "Notify a teammate of an assignment or comment", gate: ALL, kind: "send" },
    ],
    userTasks: ["Ask a question", "Edit my own profile"],
    journey: { id: "every-page" },
  },
  {
    id: "legacy-crm",
    label: "Legacy CRM records",
    sidebar: null,
    pages: [],
    redirects: [],
    api: ["crm/pm-records", "crm/sales-reps"],
    publicApi: [],
    actions: [
      { action: "Read and write PM records and sales reps", gate: ALL, kind: "edit" },
      { action: "Delete one", gate: FULL, kind: "delete" },
    ],
    userTasks: [],
    journey: { notWalked: "No admin page calls these routes (checked 2026-12-18); the walkthrough walks pages." },
  },
  {
    id: "staging",
    label: "Staging only",
    sidebar: null,
    pages: [],
    redirects: [],
    api: ["staging"],
    publicApi: [],
    actions: [{ action: "Load the made-up staging records", gate: "isPreview, checkAuthProject and a super admin (404 off a preview)", kind: "create" }],
    userTasks: ["Load made-up data on a preview"],
    journey: { notWalked: "The walkthrough runs the seed before its journeys; it is a fixture, not an area people work in." },
  },
]

/** Who may open a page, read from ADMIN_PAGE_ROLES: the role list, or "founder". */
export function pageRolesOf(page: string): readonly AdminRole[] | "founder" {
  const key = adminPageKey(page)
  if (!key) throw new Error(`${page} is not under /admin`)
  return ADMIN_PAGE_ROLES[key]
}

/** Whether a folder covers a route path: the folder itself, or anything below it. */
export function folderCovers(folder: string, route: string): boolean {
  return route === folder || route.startsWith(folder + "/")
}

/** The area a route under app/api/admin belongs to: the one with the longest folder covering it. */
export function areaOfRoute(route: string): AdminArea | null {
  let best: { area: AdminArea; len: number } | null = null
  for (const area of ADMIN_AREAS) {
    for (const folder of area.api) {
      if (folderCovers(folder, route) && (!best || folder.length > best.len)) best = { area, len: folder.length }
    }
  }
  return best?.area ?? null
}

/** The area a page belongs to, by its exact app-router path or redirect. */
export function areaOfPage(page: string): AdminArea | null {
  return ADMIN_AREAS.find((a) => a.pages.includes(page) || a.redirects.includes(page)) ?? null
}

/**
 * What the staging walkthrough must never call (TSK-86): anything that sends, publishes, generates, spends (Apollo,
 * model credits, storage), touches finance, connects a third party, or runs a founder-only or migration action. The
 * browser aborts a matching request and the area's test fails with it; the walkthrough's own API helper refuses one
 * before it is made.
 *
 * Most entries block writes only (POST, PUT, PATCH, DELETE): a page's own reads, founder-only ones included, answer a
 * test role 403 and change nothing. OAuth connects and callbacks, finance and the public site's forms are blocked for
 * every method.
 *
 * e2e/walkthrough/blocklist.test.ts scans every route under app/api for a send, publish, spend, connect or founder
 * marker and fails when such a route's write is not blocked here, so a new send path cannot slip past it.
 */

/** "write" is POST, PUT, PATCH and DELETE; a list names exactly the methods blocked. */
export type BlockMethods = "write" | "all" | readonly ("POST" | "PUT" | "PATCH" | "DELETE")[]

export interface BlockRule {
  /** Matched against the URL's pathname. */
  pattern: RegExp
  methods: BlockMethods
  why: string
}

const SEG = "[^/]+"

export const BLOCKED: readonly BlockRule[] = [
  // Sends: email, outreach, sequences, replies, shares, notifications, Mailchimp.
  { pattern: new RegExp(`^/api/admin/leads/${SEG}/(send-outreach|sequence)$`), methods: "write", why: "sends outreach" },
  { pattern: new RegExp(`^/api/admin/contact-forms/${SEG}/reply$`), methods: "write", why: "sends a reply" },
  { pattern: /^\/api\/admin\/review(\/|$)/, methods: "write", why: "approves and sends an agent draft (founder)" },
  { pattern: /^\/api\/admin\/ask(\/|$)/, methods: "write", why: "Ask: asks a model, sends, and confirms or undoes its writes" },
  { pattern: new RegExp(`^/api/admin/brands/${SEG}/shares(/|$)`), methods: "write", why: "shares the brand book by email" },
  { pattern: /^\/api\/admin\/crm\/notifications$/, methods: "write", why: "emails a teammate" },
  { pattern: /^\/api\/admin\/mailchimp(\/|$)/, methods: "write", why: "writes to Mailchimp" },
  { pattern: /^\/api\/admin\/crm\/tags$/, methods: "write", why: "writes tags to Mailchimp" },
  // Publishes: posts, Feed, blog, brand profiles, owned Meta pages.
  { pattern: /^\/api\/admin\/crm\/content-posts(\/|$)/, methods: "write", why: "approves, publishes or notifies on posts" },
  { pattern: /^\/api\/admin\/content(\/|$)/, methods: "write", why: "content runs, generation, uploads and send-back" },
  { pattern: /^\/api\/admin\/content-pipeline(\/|$)/, methods: "write", why: "generates and runs the content pipeline" },
  { pattern: /^\/api\/admin\/brand-profiles(\/|$)/, methods: "write", why: "edits, publishes or restores a brand profile" },
  { pattern: /^\/api\/admin\/owned-meta(\/|$)/, methods: "all", why: "connects Canva" },
  { pattern: /^\/api\/owned-meta(\/|$)/, methods: "all", why: "publishes to owned Meta pages" },
  { pattern: /^\/api\/feed-submit$/, methods: "write", why: "publishes to the public Feed" },
  { pattern: /^\/api\/blog(\/|$)/, methods: "write", why: "publishes to the public blog" },
  // Creating a lead sends a GA4 event (trackLeadCapture in lib/firestore-leads.ts): every way a lead is made.
  { pattern: /^\/api\/admin\/leads$/, methods: "write", why: "creates a lead, which sends a GA4 event" },
  { pattern: /^\/api\/admin\/leads\/promote-from-audience$/, methods: "write", why: "creates leads, which sends GA4 events" },
  { pattern: new RegExp(`^/api/admin/leads/${SEG}/convert$`), methods: "write", why: "converts a lead, which sends a GA4 event" },
  { pattern: /^\/api\/admin\/submissions\/bulk-convert-leads$/, methods: "write", why: "creates leads, which sends GA4 events" },
  // The four routes a journey writes to (blocklist.test.ts, EXEMPT): every other write on them is blocked here.
  { pattern: /^\/api\/admin\/crm\/tasks$/, methods: ["POST"], why: "creates a task; the To do journey only comments and tries a refused delete" },
  { pattern: /^\/api\/admin\/crm\/clients$/, methods: ["POST", "DELETE"], why: "creates or deletes a deal; the Opportunities journey only updates one" },
  { pattern: new RegExp(`^/api/admin/leads/${SEG}$`), methods: ["DELETE"], why: "deletes a lead; the Leads journey only updates its own" },
  { pattern: /^\/api\/admin\/crm\/brand-goals$/, methods: "write", why: "sets the company's yearly goals: the founder's alone" },
  { pattern: /^\/api\/admin\/crm\/cohort-tasks$/, methods: ["POST", "DELETE"], why: "creates or deletes a cohort task; the Cohorts journey only moves one" },
  // Spends: Apollo, model credits, storage.
  { pattern: /^\/api\/admin\/prospecting\/(search|translate|reveal|approve)$/, methods: "write", why: "spends Apollo credits or calls a model" },
  { pattern: new RegExp(`^/api/admin/leads/${SEG}/(research|generate-draft)$`), methods: "write", why: "calls a model" },
  { pattern: /^\/api\/admin\/crm\/generate-asset$/, methods: "write", why: "generates images or video" },
  { pattern: /^\/api\/admin\/engine(\/|$)/, methods: "write", why: "runs the engine's live check or an exam" },
  { pattern: /^\/api\/admin\/agent(\/|$)/, methods: "write", why: "the agents' switch, Polí, the scout and the step-up (founder)" },
  { pattern: /^\/api\/parse-event$/, methods: "all", why: "calls a model on a fetched page" },
  { pattern: /^\/api\/upload(\/|$)/, methods: "write", why: "writes to Blob storage" },
  // Finance, third-party connections, founder-only and one-shot actions.
  { pattern: /^\/api\/admin\/finance(\/|$)/, methods: "all", why: "finance (founder)" },
  { pattern: /^\/api\/admin\/core\/google-contacts(\/|$)/, methods: "all", why: "the founder's Google Contacts" },
  { pattern: /^\/api\/admin\/core(\/|$)/, methods: "write", why: "people, organizations, inbox triage, merges and cleanup: their modules reach Google Contacts, and no journey writes here" },
  { pattern: /^\/api\/admin\/(pilot-migration|refs|crm\/migrate-tasks|migrate-partner-leads-to-audience)(\/|$)/, methods: "write", why: "a one-shot migration" },
  { pattern: /^\/api\/admin\/email-signups\/(migrate-aimsatx|rollback-aimsatx-migration)$/, methods: "write", why: "a one-shot migration" },
  { pattern: /^\/api\/admin\/team-members$/, methods: "write", why: "changes the roster" },
  // The public site's forms, newsletters and webhooks: never part of an admin journey.
  {
    pattern: /^\/api\/(contact-form|newsletter|sdoh-newsletter|thefeed-newsletter|txmx-newsletter|sdoh-impact-report|mailchimp|unsubscribe|lead-with-ops|public|webhooks|slack|cron|cron-health|434)(\/|$)/,
    methods: "all",
    why: "the public site, a webhook or a cron",
  },
]

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"])

/** The rule that blocks a request, or null when it may go ahead. */
export function blockedBy(method: string, pathname: string): BlockRule | null {
  const m = method.toUpperCase()
  const path = pathname.split(/[?#]/)[0].replace(/\/+$/, "") || "/"
  for (const rule of BLOCKED) {
    if (rule.methods === "write" && !WRITES.has(m)) continue
    if (Array.isArray(rule.methods) && !rule.methods.includes(m)) continue
    if (rule.pattern.test(path)) return rule
  }
  return null
}

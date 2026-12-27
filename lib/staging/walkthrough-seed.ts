import { SEED_MARK, type SeedDoc } from "./seed"
import { walkthroughAccount } from "./walkthrough-accounts"
import { sourceTag, tagsForSource } from "../mailchimp-tags"

/**
 * The staging walkthrough's records (TSK-86): what the walkthrough's journeys read and act on, beyond the base seed in
 * lib/staging/seed.ts. Written with it, by the same guarded writer (writeStagingSeed refuses any project but
 * c434-staging), from the preview-only route app/api/admin/staging/seed or scripts/staging/seed.ts.
 *
 * Invented throughout, as the base seed is: example.com addresses, 555 numbers, invented companies, `[Staging]` titles.
 * Fixed ids starting `seed-walk-`, each marked `seed: "staging-seed"`, so a second run overwrites the first. Dates
 * follow `now`, so nothing ages out (the Opportunities page archives a closed deal untouched for 60 days).
 *
 * What it adds, and why:
 *  - two partner lists (a list is the members sharing a `partnerSlug`; there is no list document): one member with a
 *    consent source, members with none (never a broadcast recipient), and one already promoted to a partner lead, for
 *    Audiences › Lists and the import page. The walkthrough never promotes a member: promoting creates a lead, and
 *    creating a lead sends a GA4 event (trackLeadCapture in lib/firestore-leads.ts), so the promoted member and its
 *    lead are seeded here instead;
 *  - one open task, lead, opportunity and cohort task owned by each walkthrough account by its roster name
 *    (walkthrough-accounts.ts), so a narrow role acts on its own record (ownsRecord in lib/admin-roles.ts);
 *  - two email signups, a Feed draft, a blog draft, an SOP draft, a deck draft, a cohort and a project event: one of
 *    each page's records.
 *
 * Nothing here can reach the public site or send: the Feed, blog and deck records are drafts (public readers return
 * published records only), the Feed draft has no scheduled time (the feed-publish cron publishes "scheduled" ones), the
 * cohort task is not a deliverable (completing a deliverable emails the team), no SOP is an outreach template, and no
 * partner slug is one a consent backfill acts on. Writing records triggers nothing: the repository has no Firestore
 * triggers, and Vercel runs crons on production only.
 */

const NAMES = {
  super: walkthroughAccount("super").name,
  full: walkthroughAccount("full").name,
  crm: walkthroughAccount("crm").name,
  intern: walkthroughAccount("intern").name,
}

export const WALK_PARTNER_LISTS = [
  { slug: "seed-example-angels", name: "[Staging] Example Angels Network" },
  { slug: "seed-sample-founders", name: "[Staging] Sample Founders Circle" },
] as const

/**
 * `crmAddress`: the address the CRM-only account signs in with, read from the staging roster by whoever seeds (it is not
 * written down here). A deal shows only to its creator and to the address it is assigned to (lib/deal-owners.ts), so
 * without it the account's deal is assigned by name alone and shows to the founder only.
 */
export function buildWalkthroughSeed(opts: { now?: Date; crmAddress?: string | null } = {}): SeedDoc[] {
  const now = opts.now ?? new Date()
  const iso = now.toISOString()
  const day = (offset: number) => new Date(now.getTime() + offset * 86_400_000).toISOString().slice(0, 10)
  const base = { seed: SEED_MARK, created_at: iso, updated_at: iso }
  const doc = (collection: string, id: string, data: Record<string, unknown>): SeedDoc => ({ collection, id, data: { ...base, ...data } })

  // ── Partner lists ──────────────────────────────────────────────────────────────────────────────────────────────
  const member = (id: string, list: (typeof WALK_PARTNER_LISTS)[number], first: string, last: string, email: string, extra: Record<string, unknown> = {}) =>
    doc("partner_list_members", id, {
      email,
      fullName: `${first} ${last}`,
      firstName: first,
      lastName: last,
      company: `${last} Capital`,
      partnerSlug: list.slug,
      partnerName: list.name,
      importedAt: iso,
      updatedAt: iso,
      tags: [...tagsForSource("partner_list_members"), `partner:${list.slug}`],
      notes: `[Staging] Imported from ${list.name}`,
      ...extra,
    })
  const [angels, founders] = WALK_PARTNER_LISTS
  const partnerLeadId = "seed-walk-lead-partner"
  const partners: SeedDoc[] = [
    member("seed-walk-member-1", angels, "Quinn", "Example", "quinn@example.com", {
      consentSource: "[Staging] Example Angels opt-in form",
      consentBy: "staging@example.com",
      consentAt: iso,
    }),
    member("seed-walk-member-2", angels, "Parker", "Sample", "parker@example.com"),
    member("seed-walk-member-3", founders, "Rowan", "Placeholder", "rowan@example.com", { promotedLeadId: partnerLeadId, promotedAt: iso }),
    member("seed-walk-member-4", founders, "Emery", "Example", "emery@example.com"),
  ]

  // ── Leads: the partner lead (cold, so US, as the cold gate requires) and one open lead per narrow role ───────────────
  const lead = (id: string, fields: Record<string, unknown>) =>
    doc("leads", id, { country: "US", location: "San Antonio, TX", score: 45, priority: "medium", status: "new", tags: ["staging"], ...fields })
  const leads: SeedDoc[] = [
    lead(partnerLeadId, {
      name: "Rowan Placeholder",
      company: "Placeholder Capital",
      email: "rowan@example.com",
      source: "partner",
      tags: [sourceTag("partner"), `partner:${founders.slug}`],
      origin_ref: { collection: "partner_list_members", id: "seed-walk-member-3", promoted_at: iso },
      created_by: "promote-from-partner_list_members",
    }),
    lead("seed-walk-lead-crm", { name: "Harper Example", company: "Example Outfitters", title: "Brand Manager", email: "harper@example.com", source: "manual", industry: "Retail", assigned_to: NAMES.crm, created_by: NAMES.crm }),
    lead("seed-walk-lead-intern", { name: "Blake Sample", company: "Sample Museum", title: "Communications Lead", email: "blake@example.com", source: "web", industry: "Culture", assigned_to: NAMES.intern, created_by: NAMES.intern }),
  ]

  // ── Opportunities: crm_clients records with is_opportunity, one per stage the board shows ──────────────────────────
  const opportunity = (id: string, fields: Record<string, unknown>) =>
    doc("crm_clients", id, { is_opportunity: true, status: "prospect", brand: "434 Media", contacts: [], tags: ["staging"], next_followup_date: day(7), ...fields })
  const opportunities: SeedDoc[] = [
    opportunity("seed-walk-opp-discovery", { title: "[Staging] Spring launch film", company_name: "Example Brewing Co", disposition: "discovery", pitch_value: 12000, doc: "25", assigned_to: NAMES.crm, ...(opts.crmAddress ? { assigned_to_address: opts.crmAddress } : {}) }),
    opportunity("seed-walk-opp-proposal", { title: "[Staging] Museum season campaign", company_name: "Sample Museum", disposition: "proposal", pitch_value: 18000, doc: "50", assigned_to: NAMES.full }),
    opportunity("seed-walk-opp-won", { title: "[Staging] Training day series", company_name: "Placeholder Athletics", disposition: "closed_won", pitch_value: 9000, doc: "100", assigned_to: NAMES.full }),
  ]

  // ── To do: one open task per account, assigned by roster name, so each one's Mine shows it ──────────────────────────
  const task = (key: keyof typeof NAMES, ref: string) =>
    doc("crm_tasks", `seed-walk-task-${key}`, {
      ref,
      title: `[Staging] Walkthrough task for ${NAMES[key]}`,
      description: "A made-up open task the staging walkthrough opens and comments on.",
      assigned_to: NAMES[key],
      assigned_by: NAMES[key],
      created_by: NAMES[key],
      status: "not_started",
      priority: "medium",
      due_date: day(3),
    })
  const tasks: SeedDoc[] = [task("super", "TSK-9101"), task("full", "TSK-9102"), task("crm", "TSK-9103"), task("intern", "TSK-9104")]

  // ── One record for each remaining page ───────────────────────────────────────────────────────────────────────────
  const pages: SeedDoc[] = [
    doc("email_signups", "seed-walk-signup-1", { email: "sky@example.com", source: "434Media", mailchimp_synced: false, mailchimp_tags: [] }),
    doc("email_signups", "seed-walk-signup-2", { email: "reese@example.com", source: "DigitalCanvas", mailchimp_synced: false, mailchimp_tags: [] }),
    doc("feed", "seed-walk-feed-draft", {
      title: "[Staging] Feed draft",
      type: "article",
      summary: "A made-up Feed draft. Never published.",
      authors: ["Staging Tester"],
      topics: ["staging"],
      slug: "seed-walk-feed-draft",
      status: "draft",
      published_date: day(0),
    }),
    doc("blog_posts", "seed-walk-blog-draft", {
      title: "[Staging] Blog draft",
      slug: "seed-walk-blog-draft",
      content: "A made-up **draft**. Never published.",
      excerpt: "A made-up draft.",
      category: "Technology",
      tags: ["staging"],
      status: "draft",
      author: "Staging Tester",
    }),
    doc("pm_sops", "seed-walk-sop", {
      title: "[Staging] Example SOP",
      category: "Operations",
      status: "draft",
      version: "1.0",
      description: "A made-up SOP for the walkthrough.",
      content: "## Steps\n1. A made-up step.\n2. Another made-up step.",
      owner: "Staging Tester",
      tags: ["staging"],
    }),
    doc("crm_decks", "seed-walk-deck", {
      share_id: "seed-walk-deck-3f9c1a7e5b2d4c80",
      name: "[Staging] Example Brewing deck",
      brand: "434 Media",
      status: "draft",
      created_by: "staging@example.com",
      slides: [{ instance_id: "seed-walk-slide-1", type: "title", texts: { company: "EXAMPLE\nBREWING", subtitle: "Presented By : 434 Media" } }],
    }),
    doc("crm_cohorts", "seed-walk-cohort", {
      name: "[Staging] Example Cohort",
      slug: "seed-walk-cohort",
      vertical: "other",
      hostBrand: "Digital Canvas",
      status: "forming",
      sponsorClientId: null,
      sponsorName: "Example Capital",
      workshopDate: day(14),
      capacity: 12,
      created_by: NAMES.full,
    }),
    doc("crm_cohort_tasks", "seed-walk-cohort-task", {
      cohortId: "seed-walk-cohort",
      squad: "build",
      week: 1,
      title: "[Staging] Outline the prototype",
      description: "A made-up cohort task, owned by the walkthrough's intern.",
      status: "not_started",
      priority: "medium",
      assigned_to: NAMES.intern,
      created_by: NAMES.intern,
      due_date: day(7),
    }),
    doc("pm_events", "seed-walk-event", {
      name: "[Staging] Example Showcase",
      date: day(21),
      start_date: day(21),
      end_date: day(21),
      status: "planning",
      venue_name: "Example Hall",
      location: "San Antonio, TX",
      description: "A made-up production event.",
      budget: 5000,
    }),
  ]

  return [...partners, ...leads, ...opportunities, ...tasks, ...pages]
}

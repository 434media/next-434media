// CRM Types for 434 Media Sales CRM
// Migrated from Airtable Base: app6lXqEqHFG9ZJ20

import type { SquadKey } from "../components/crm/types"
import type { NextOwner } from "../lib/next-owner"

// Base record interface with common fields
export interface BaseRecord {
  id: string
  created_at: string
  updated_at: string
}

// Client status enum
export type ClientStatus = 
  | "active" 
  | "inactive" 
  | "prospect" 
  | "churned" 
  | "on_hold"

// Opportunity stage enum
// Funnel bottom-half stages — aligned to the funnel ladder (lib/kpis/funnel.ts)
// and the ClientRecord `disposition`. The legacy lead/qualified/negotiation values
// were retired: opportunities live in Discovery → Proposal → Closed-Won, with
// Closed-Lost as the exit.
export type OpportunityStage =
  | "discovery"
  | "proposal"
  | "closed_won"
  | "closed_lost"

// Priority level enum
export type Priority = "low" | "medium" | "high" | "urgent"

// Task status enum
export type TaskStatus = 
  | "not_started" 
  | "in_progress" 
  | "completed" 
  | "blocked" 

// Platform types
export type PlatformType = 
  | "instagram" 
  | "facebook" 
  | "linkedin" 
  | "tiktok" 
  | "youtube" 
  | "twitter" 
  | "website" 
  | "email" 
  | "other"

// ============================================
// CLIENT RECORDS
// ============================================

// Contact information for a client
export interface ClientContact {
  id: string
  first_name: string
  last_name: string
  name?: string  // For backwards compatibility - computed from first_name + last_name
  email?: string
  phone?: string
  role?: string
  is_primary?: boolean
  address?: string
  city?: string
  state?: string
  zipcode?: string
  date_of_birth?: string
}

export interface ClientRecord extends BaseRecord {
  /** Short reference for people (lib/record-refs.ts): display and lookup only; the Firestore id stays the key. */
  ref?: string
  /** Where a promoted record came from, e.g. "PRJ-205". */
  from_ref?: string
  // Basic Info
  name: string
  company_name?: string
  department?: string  // For large clients with multiple departments (e.g., "Marketing", "HR", "IT")
  title?: string  // Opportunity title
  email?: string
  phone?: string
  
  // Multiple contacts support
  contacts?: ClientContact[]
  
  // Business Details
  industry?: string
  website?: string
  address?: string
  city?: string
  state?: string
  zip_code?: string
  
  // Relationship
  status: ClientStatus
  lead_source?: string
  assigned_to?: string // Sales rep ID
  
  // Engagement
  last_contact_date?: string
  next_followup_date?: string
  notes?: string
  
  // Financial
  lifetime_value?: number
  monthly_retainer?: number

  /** Who created the record, as an owner key: today a sign-in address (lib/deal-owners.ts). The store stamps it; no save changes it. */
  created_by?: string
  /** On a deal, the owner key behind `assigned_to`: today a sign-in address, looked up by the store when the assignee is set. Never sent in. */
  assigned_to_key?: string
  
  // Social
  instagram_handle?: string
  linkedin_url?: string
  
  // Sales/Opportunity fields
  brand?: "434 Media" | "Vemos Vamos" | "DEVSA" | "Digital Canvas" | "TXMX Boxing"
  pitch_value?: number
  source?: string
  is_opportunity?: boolean
  client_id?: string  // On an opportunity row: FK to its parent client row (the won/active account)
  // Funnel stage (bottom half). open→discovery, pitched→proposal renamed to match
  // lib/kpis/funnel.ts. Kept in sync with the Disposition type in components/crm/types.ts.
  disposition?: "discovery" | "proposal" | "closed_won" | "closed_lost"
  doc?: "25" | "50" | "75" | "90" | "100"
  web_links?: string[]  // Array of URLs for opportunities
  docs?: string[]  // Array of document URLs for opportunities
  
  // Archive fields (for closed opportunities)
  is_archived?: boolean  // Whether this opportunity is archived
  archived_at?: string  // Date when the opportunity was archived
  
  // Linked records
  opportunity_ids?: string[]
  pm_record_ids?: string[]

  // Free-form labels. normalizeClientRecord in lib/firestore-crm.ts has always
  // read and written this field; it just was not declared here, so populating
  // it was a type error at the one place that does it.
  tags?: string[]
}

// ============================================
// OPPORTUNITIES
// ============================================
export interface Opportunity extends BaseRecord {
  /** Short reference for people (lib/record-refs.ts): display and lookup only; the Firestore id stays the key. */
  ref?: string
  /** Where a promoted record came from, e.g. "PRJ-205". */
  from_ref?: string
  // Basic Info
  name: string
  description?: string
  
  // Client Link
  client_id?: string
  client_name?: string
  
  // Sales Info
  stage: OpportunityStage
  probability?: number // 0-100
  
  // Value
  value?: number
  currency?: string
  /** Whose the deal is, as on ClientRecord. */
  created_by?: string
  assigned_to_key?: string
  
  // Timeline
  expected_close_date?: string
  actual_close_date?: string
  
  // Assignment
  owner_id?: string
  owner_name?: string
  
  // Details
  services?: string[] // What services are being proposed
  notes?: string
  
  // Tracking
  lost_reason?: string
  won_reason?: string
  competitors?: string[]
}

// ============================================
// PM RECORDS (Project Management)
// ============================================
export interface PMRecord extends BaseRecord {
  // Basic Info
  project_name: string
  description?: string
  
  // Client Link
  client_id?: string
  client_name?: string
  
  // Status
  status: "planning" | "active" | "on_hold" | "completed" | "cancelled"
  health: "on_track" | "at_risk" | "off_track"
  
  // Timeline
  start_date?: string
  end_date?: string
  deadline?: string
  
  // Budget
  budget?: number
  spent?: number
  
  // Assignment
  pm_id?: string
  pm_name?: string
  team_members?: string[]
  
  // Details
  scope?: string
  deliverables?: string[]
  notes?: string
  
  // Linked
  opportunity_id?: string
  task_ids?: string[]
}

// ============================================
// BUDGET VIEW
// ============================================
export interface BudgetView extends BaseRecord {
  // Identifier
  name: string
  description?: string
  
  // Period
  period_type: "monthly" | "quarterly" | "annual"
  period_start: string
  period_end: string
  
  // Amounts
  allocated_budget: number
  spent: number
  remaining: number
  
  // Breakdown
  category?: string
  project_id?: string
  client_id?: string
  
  // Status
  status: "under_budget" | "on_budget" | "over_budget"
  variance_percent?: number
  
  // Notes
  notes?: string
}

// ============================================
// MASTER LIST (Combined Overview)
// ============================================
export interface MasterListItem extends BaseRecord {
  // Core Info
  name: string
  type: "client" | "opportunity" | "project" | "task" | "lead"
  
  // Status
  status: string
  priority?: Priority
  
  // Assignment
  owner?: string
  team?: string[]
  
  // Timeline
  due_date?: string
  
  // Value
  value?: number
  
  // Linked IDs
  reference_id?: string
  reference_type?: string
  
  // Display
  tags?: string[]
  color_code?: string
}

// ============================================
// DAILY SUMMARY
// ============================================
export interface DailySummary extends BaseRecord {
  // Date
  date: string
  
  // Metrics
  new_leads: number
  opportunities_created: number
  opportunities_won: number
  opportunities_lost: number
  revenue_closed: number
  
  // Activity
  calls_made: number
  emails_sent: number
  meetings_held: number
  tasks_completed: number
  
  // Pipeline
  pipeline_value: number
  pipeline_count: number
  
  // Notes
  highlights?: string
  challenges?: string
  notes?: string
}

// ============================================
// TASK LIST (Base interface for all task lists)
// ============================================

// Brand type for task assignment
export type Brand =
  | "434 Media"
  | "Vemos Vamos"
  | "DEVSA"
  | "Digital Canvas"
  | "TXMX Boxing"

// Task attachment interface
export interface TaskAttachment {
  id: string
  name: string
  type: "image" | "document" | "link"
  url: string
  uploaded_by: string
  uploaded_at: string
}

// Task comment interface
export interface TaskComment {
  id: string
  content: string
  author_name: string
  author_email: string
  author_avatar?: string
  created_at: string
  updated_at?: string
  mentions?: string[] // Array of user emails mentioned
}

export interface Task extends BaseRecord {
  /** Short reference for people (lib/record-refs.ts): display and lookup only; the Firestore id stays the key. */
  ref?: string
  /** Where a promoted record came from, e.g. "PRJ-205". */
  from_ref?: string
  // Basic Info
  title: string
  description?: string
  
  // Assignment
  assigned_to: string // Team member name or ID
  assigned_by?: string
  brand?: Brand // Which brand this task belongs to
  
  // Status
  status: TaskStatus
  priority: Priority
  
  // Timeline
  due_date?: string
  completed_date?: string
  
  // Links
  client_id?: string
  client_name?: string
  project_id?: string
  opportunity_id?: string
  
  // Effort
  estimated_hours?: number
  actual_hours?: number
  
  // Notes
  notes?: string
  tags?: string[]
  
  // Extended fields
  web_links?: string[] // Array of URLs
  attachments?: TaskAttachment[]
  comments?: TaskComment[]
  tagged_users?: string[] // Array of user emails
  /** Who acts next (lib/next-owner.ts). Absent: the owner (`assigned_to`). Set by the server's checked paths only. */
  next_owner?: NextOwner

  // Opportunity fields. A task can be promoted onto the opportunities kanban,
  // where it sits in the same columns as a ClientRecord — so it carries the
  // same three fields, with the same unions (see ClientRecord above).
  //
  // These read as dead if you only grep the task surfaces: nothing on the task
  // table or drawer touches them. They are load-bearing in the kanban
  // (OpportunitiesKanbanView reads task.disposition for the column and
  // task.doc for the confidence filter) and CLAUDE.md calls them out as
  // not-to-be-pruned. They were being read in lib/firestore-crm.ts without
  // being declared here, which is why `rawItem.disposition as Task["disposition"]`
  // was a type error rather than a cast.
  is_opportunity?: boolean
  disposition?: "discovery" | "proposal" | "closed_won" | "closed_lost"
  doc?: "25" | "50" | "75" | "90" | "100"
}

// Specific task lists extend the base Task interface
export interface JakeTaskList extends Task {
  assigned_to: "Jake"
}

export interface PMTaskList extends Task {
  pm_specific_notes?: string
  project_phase?: string
}

export interface MarcTaskList extends Task {
  assigned_to: "Marc"
}

export interface StacyTaskList extends Task {
  assigned_to: "Stacy"
}

export interface JesseTaskList extends Task {
  assigned_to: "Jesse"
}

export interface BarbTaskList extends Task {
  assigned_to: "Barb"
}

export interface TeamsTaskList extends Task {
  team_name: string
  team_members?: string[]
}

export interface CompletedTask extends Task {
  status: "completed"
  completed_date: string
  completion_notes?: string
}

// Note: the closed-won/lost/archived lifecycle now lives on ClientRecord
// (is_opportunity + disposition=closed_won|closed_lost, plus is_archived). The
// former ClosedWonLead / ClosedLostLead / ArchivedLead interfaces backed a frozen
// Airtable import (crm_*_leads collections, kept as a read-only cold archive) and
// were retired once nothing read or wrote those collections.

// ============================================
// PLATFORMS
// ============================================
export interface Platform extends BaseRecord {
  // Basic Info
  name: string
  type: PlatformType
  
  // Details
  description?: string
  url?: string
  
  // Pricing
  monthly_cost?: number
  
  // Usage
  is_active: boolean
  client_ids?: string[] // Clients using this platform
  
  // Analytics Integration
  has_analytics: boolean
  analytics_api_key?: string
  
  // Notes
  notes?: string
}

// ============================================
// SALES REPS
// ============================================
export interface SalesRep extends BaseRecord {
  // Personal Info
  name: string
  email: string
  phone?: string
  
  // Role
  title?: string
  department?: string
  is_active: boolean
  
  // Performance
  quota?: number
  quota_period?: "monthly" | "quarterly" | "annual"
  
  // Assignments
  client_ids?: string[]
  opportunity_ids?: string[]
  
  // Avatar
  avatar_url?: string
  
  // Notes
  notes?: string
}

// ============================================
// PIE CHART DATA (Barb Pie Chart & Pie Slices)
// ============================================
export interface BarbPieChart extends BaseRecord {
  // Chart Info
  chart_name: string
  chart_type: string
  
  // Data
  total_value: number
  
  // Display
  title?: string
  subtitle?: string
  
  // Linked slices
  slice_ids?: string[]
}

export interface PieSlice extends BaseRecord {
  // Slice Info
  label: string
  value: number
  percentage?: number
  
  // Display
  color?: string
  order?: number
  
  // Link to chart
  chart_id?: string
  
  // Meta
  category?: string
  notes?: string
}

// ============================================
// COLLECTION NAMES
// ============================================
export const CRM_COLLECTIONS = {
  CLIENT_RECORDS: "crm_clients",
  OPPORTUNITIES: "crm_opportunities",
  PM_RECORDS: "crm_pm_records",
  BUDGET_VIEW: "crm_budget_view",
  MASTER_LIST: "crm_master_list",
  DAILY_SUMMARY: "crm_daily_summary",
  TASKS_JAKE: "crm_tasks_jake",
  TASKS_PM: "crm_tasks_pm",
  TASKS_MARC: "crm_tasks_marc",
  TASKS_STACY: "crm_tasks_stacy",
  TASKS_JESSE: "crm_tasks_jesse",
  TASKS_BARB: "crm_tasks_barb",
  TASKS_TEAMS: "crm_tasks_teams",
  TASKS_COMPLETED: "crm_tasks_completed",
  CLOSED_LOST_LEADS: "crm_closed_lost_leads",
  CLOSED_WON_LEADS: "crm_closed_won_leads",
  ARCHIVED_LEADS: "crm_archived_leads",
  // The live admin roster, managed in Settings, Team members.
  TEAM_MEMBERS: "crm_team_members",
  PLATFORMS: "crm_platforms",
  SALES_REPS: "crm_sales_reps",
  BARB_PIE_CHART: "crm_barb_pie_chart",
  PIE_SLICES: "crm_pie_slices",
  CONTENT_POSTS: "crm_content_posts",
  GENERATION_JOBS: "crm_generation_jobs",
  // Reusable media library — generated (and later uploaded) assets persisted
  // independently of any content post, browsable + reusable in the Studio.
  ASSETS: "crm_assets",
  DECKS: "crm_decks",
  LEADS: "leads",
  // Addresses Mailchimp permanently deleted and refuses to take back, keyed by lowercased email
  // (lib/firestore-mailchimp-removed.ts). The hourly push skips them; consent given again clears the mark.
  MAILCHIMP_REMOVED: "mailchimp_removed",
  // Outbound ICP cohorts — system-of-record rows (master §5.6–5.10), written by
  // the 434-context sor-sync loader, read-only here. Not the Digital Canvas
  // cohorts below.
  ICP_COHORTS: "icp_cohorts",
  // The base ICP the prospecting translator is prompted with, one document (`base`): a system-of-record row loaded by
  // the same sor-sync loader from 434-context's seed (icp_base.json, TSK-130), read-only here. Internal.
  ICP_BASE: "icp_base",
  // Digital Canvas cohort program
  COHORTS: "crm_cohorts",
  BUILDERS: "crm_builders",
  COHORT_TASKS: "crm_cohort_tasks",
  PAINPOINTS: "crm_painpoints",
  // Content pipeline (lib/content-pipeline/): one Generate request is a job; each story it opens is a draft that
  // becomes a crm_content_posts record in Review. Working state under a lease, not content: the board reads posts.
  CONTENT_PIPELINE_JOBS: "content_pipeline_jobs",
  CONTENT_PIPELINE_DRAFTS: "content_pipeline_drafts",
  // Settings the pipeline reads at run time; doc "mcu_seeds" holds the private Tracker seeds (not in this repo).
  CONTENT_PIPELINE_CONFIG: "content_pipeline_config",
  // Generate's per-person limit (lib/content-pipeline/generate-limit.ts): one document per requester, keyed by a hash of
  // the email, holding their recent starts. Server only.
  CONTENT_PIPELINE_GENERATE_LIMITS: "content_pipeline_generate_limits",
  // Brand profiles (lib/firestore-brand-profiles.ts): one document per brand, draft and published, with every
  // published version kept in its versions subcollection. The content pipeline reads the published one per request.
  BRAND_PROFILES: "brand_profiles",
  // Brand-book shares with vendors (lib/firestore-brand-shares.ts, plan v11.2.1 Step 4 item 4): one document per
  // share, holding the link token's hash (never the token), the pinned profile version, recipient, sender, expiry,
  // revoked flag and the Resend message id; each view of the link in its views subcollection.
  BRAND_SHARES: "brand_shares",
  // The send guards for brand_shares, taken in one transaction with the share: a per-requester per-day counter
  // (cap-<hash>-<day>) and a repeat key per requester, brand, recipient and version (key-<hash>).
  BRAND_SHARE_GUARDS: "brand_share_guards",
  // Personal data that used to be hard-coded in this public repository. Server-side reads only.
  // One document per event slug: role tag → registrant emails, joined onto named-DB registrations at read time
  // (lib/firestore-event-role-overlays.ts).
  EVENT_ROLE_OVERLAYS: "event_role_overlays",
  // One document per travel project slug: dates, travellers and their routes; the itinerary is its `itinerary` subcollection
  // (lib/firestore-travel-projects.ts). Read behind the travel viewer gate; access records are in travel_access.
  TRAVEL_PROJECTS: "travel_projects",
  // One document per notification route id: {to, cc} mailboxes for an internal notification email
  // (lib/firestore-notification-routes.ts). The Lead with Ops call request reads "lead-with-ops-call-request".
  NOTIFICATION_ROUTES: "notification_routes",
  // The core data model (V1 item 4, 434-context `04 Build/434_Core_Data_Model_Spec.md`; types in
  // types/core-model.ts). One Person per email and one Organization per domain, each claimed through its index
  // collection inside a transaction. Activities are written once and never edited; triage is its own record,
  // keyed on the activity id, so activities read from old collections are triaged the same way. Merges are
  // explicit and logged. Old collections are read in at read time (lib/core-model/read.ts), never written.
  PEOPLE: "crm_people",
  ORGANIZATIONS: "crm_organizations",
  AFFILIATIONS: "crm_affiliations",
  ACTIVITIES: "crm_activities",
  ACTIVITY_TRIAGE: "crm_activity_triage",
  /** Overflow parts of a broadcast's recipient list (emails only, never the body). */
  MESSAGE_RECIPIENTS: "crm_message_recipients",
  PERSON_EMAILS: "crm_person_emails",
  ORG_DOMAINS: "crm_org_domains",
  MERGES: "crm_merges",
  /**
   * The Cleanup screen's runs (TSK-117; lib/core-model/cleanup-server.ts): one document per plan, with its counts and
   * batches, the records to move in an `items` subcollection, and a `moves` subcollection naming each record a run moved
   * and the values the move changed. Founder only. A move holds no contact fields beyond ids and a phone note's text; an
   * add run's items hold the name, address and sources of each new person, which nothing else has until they are added.
   */
  CLEANUP_RUNS: "crm_cleanup_runs",
  /**
   * Send approvals (V1 item 4, the proof slice; lib/send-approval.ts, lib/agent/send-email.ts): one per draft that waits
   * for the founder. Holds what will be sent, in full, so the personal content stays in the CRM; the ledger
   * (`agent_ledger`) holds only its id and hash.
   */
  SEND_APPROVALS: "crm_send_approvals",
  /** Decision memory (V1 item 4): what was chosen about a Person, Organization or Opportunity, why, and when to look again. */
  DECISIONS: "crm_decisions",
  /** What the retired Google Contacts sync left waiting. Only the unwind reads it, to empty it (lib/core-model/phone-contacts-unwind-server.ts). */
  GOOGLE_CONTACT_ARRIVALS: "crm_google_contact_arrivals",
  /** The company lookup's log: one line per Apollo lookup, with the credits it spent (lib/core-model/company-lookup.ts). */
  COMPANY_LOOKUPS: "crm_company_lookups",
  /** The company lookup's daily count, one doc per UTC day, reserved in a transaction against the daily cap. */
  COMPANY_LOOKUP_DAYS: "crm_company_lookup_days",
  /**
   * The founder step-up (TSK-114, H8; lib/founder-step-up-server.ts). Server-only: the founder's passkeys (public keys
   * and sign counts, no secret), single-use two-minute challenges, and ten-minute step-up records keyed by a hash of
   * the cookie's id and bound to the session.
   */
  FOUNDER_PASSKEYS: "founder_passkeys",
  FOUNDER_STEP_UP_CHALLENGES: "founder_step_up_challenges",
  FOUNDER_STEP_UPS: "founder_step_ups",
} as const

// ============================================
// DIGITAL CANVAS COHORT — cohort + builder model
// ============================================

// Industry vertical for cohorts and painpoints. ONE shared enum (reused by the
// painpoint pipeline + GTM targeting). Distinct from a team member's SquadKey
// (which intern team) and from AdminRole (access).
export type Vertical =
  | "cybersecurity"
  | "fintech"
  | "military"
  | "health"
  | "science"
  | "education"
  | "aerospace"
  | "sales_media"
  | "other"

export const VERTICAL_LABELS: Record<Vertical, string> = {
  cybersecurity: "Cybersecurity",
  fintech: "Fintech",
  military: "Military",
  health: "Health",
  science: "Science",
  education: "Education",
  aerospace: "Aerospace",
  sales_media: "Sales & Media",
  other: "Other",
}

// A cohort = one ~6-week Digital Canvas program instance. The sponsor
// (underwriter) is a reused crm_clients record (tagged "underwriter"); only the
// link lives here. Painpoints (Section 4) point at a cohort via cohortId.
export type CohortStatus =
  | "forming" // sponsor committed, scoping
  | "problem_set" // authoring + vetting painpoints
  | "recruiting" // open for builder applications
  | "active" // workshop weekend + 6-week bridge
  | "demo_day"
  | "complete"
  | "cancelled"

export interface Cohort {
  id: string
  name: string
  slug?: string // URL handle derived from name (e.g. "434-media"); doc id stays the FK
  vertical: Vertical
  hostBrand: Brand
  sponsorClientId?: string | null // FK → crm_clients (the underwriter)
  sponsorName?: string // denormalized for display
  status: CohortStatus
  workshopDate?: string
  bridgeStart?: string
  bridgeEnd?: string
  demoDayDate?: string
  capacity?: number
  notes?: string
  created_at: string
  updated_at: string
  created_by?: string
}

// A builder = an external program participant (solo or 2–3 person team). NOT a
// crm_team_members record — builders never get an admin login. The status
// rollup across a cohort's builders is the source for cohort metrics (Section 7).
export type BuilderStatus =
  | "applied"
  | "accepted"
  | "active"
  | "shipped"
  | "demoed"
  | "withdrawn"

export interface Builder {
  id: string
  cohortId: string // FK → crm_cohorts
  name: string
  teamName?: string
  email?: string
  status: BuilderStatus
  prototypeUrl?: string
  notes?: string
  created_at: string
  updated_at: string
}

// A cohort task — the squad-grouped work board for a cohort (Section 3). Reuses
// the Task shape (status / priority / comments / attachments) but lives in ONE
// collection (crm_cohort_tasks), NOT the owner-partitioned crm_tasks_* set, so
// interns can own tasks without per-person collections. assigned_to is a
// team-member id/email, not a display name.
export interface CohortTask {
  id: string
  cohortId: string // FK → crm_cohorts
  squad: SquadKey // which squad owns it
  week?: number // 1–6 cadence bucket
  isDeliverable?: boolean // the "Ship by Friday" items
  is_archived?: boolean // tucked off the active board once a week wraps; kept for the record + rollup
  title: string
  description?: string
  assigned_to?: string
  status: TaskStatus
  priority?: Priority
  due_date?: string
  tags?: string[]
  web_links?: string[]
  attachments?: TaskAttachment[]
  comments?: TaskComment[]
  created_at: string
  updated_at: string
  created_by?: string
}

// ============================================
// DIGITAL CANVAS COHORT — painpoint intake pipeline (Section 4)
// ============================================

// The "front door" to the program: an underwriter's real operational problem,
// captured once and translated for TWO audiences — a salesperson (why a sponsor
// should fund solving it) and a workshop builder (what to ship against it). The
// Underwriter Onboarding squad authors these; vetted ones are activated into a
// cohort's problem set. Lifecycle: submitted → triaged → vetted → activated,
// with rejected/archived as terminal parking.
export type PainpointStatus =
  | "submitted" // raw intake (public form or manual), not yet reviewed
  | "triaged" // reviewed, kept — worth developing
  | "vetted" // passed the venture-credibility bar (cost + workaround + evidence)
  | "activated" // assigned to a cohort's problem set
  | "rejected" // generic / not credible
  | "archived" // parked for a future cohort

export type PainpointSource =
  | "public_form" // submitted via the public intake form
  | "manual" // entered by an intern/operator in the admin
  | "interview" // captured from an underwriter conversation
  | "inbox" // promoted from an inbox submission

export interface Painpoint {
  id: string
  title: string // short, specific label
  vertical: Vertical // shared industry enum
  status: PainpointStatus
  source: PainpointSource

  // The underwriter who surfaced it (who feels the pain). Sponsor links to a
  // reused crm_clients record tagged "underwriter"; name denormalized for display.
  underwriterName?: string
  underwriterRole?: string
  contactEmail?: string // follow-up address (captured by the public intake form)
  sponsorClientId?: string | null // FK → crm_clients
  sponsorName?: string

  // Bi-audience translation — the Underwriter Onboarding squad's core artifact.
  problemStatement: string // the raw operational problem, in the underwriter's terms
  salesFraming?: string // why a sponsor/buyer cares — the GTM angle
  builderBrief?: string // the buildable problem a workshop builder could ship against

  // Venture-credibility / specificity (PAINstorming-style — forces the "highly
  // specific, venture-credible" bar instead of generic answers).
  whoIsAffected?: string // which role/team feels it
  currentWorkaround?: string // what they do today (proves the pain is real)
  costImpact?: string // quantified $ / time / risk — the market-sizing input (Section 7)
  frequency?: string // how often it bites
  evidence?: string // links/quotes backing the claim

  // Program linkage — set when the painpoint is activated into a cohort.
  cohortId?: string | null // FK → crm_cohorts
  tags?: string[]
  notes?: string
  created_at: string
  updated_at: string
  created_by?: string
}

export const PAINPOINT_STATUS_LABELS: Record<PainpointStatus, string> = {
  submitted: "Submitted",
  triaged: "Triaged",
  vetted: "Vetted",
  activated: "Activated",
  rejected: "Rejected",
  archived: "Archived",
}

export const PAINPOINT_SOURCE_LABELS: Record<PainpointSource, string> = {
  public_form: "Public form",
  manual: "Manual",
  interview: "Interview",
  inbox: "Inbox",
}

// ============================================
// LEADS — upstream layer before opportunities
// ============================================

export type LeadStatus =
  | "new"
  | "ready"
  | "contacted"
  | "engaged"
  | "converted"
  | "archived"

export type LeadSource =
  | "event"
  | "web"
  | "manual"
  | "newsletter"
  | "referral"
  // Imported from a partner-shared roster or a purchased contact list.
  // Distinct from "referral" (one-off intro) and "manual" (admin typed in
  // a single record) because the provenance is wholesale and the lead
  // hasn't expressed direct intent to us — useful for scoring.
  | "partner"
  // Inbound from a social platform (Instagram, LinkedIn, TikTok, etc.).
  // Used for cross-channel attribution back to the social analytics surfaces.
  // The specific platform should be inferred from `platform`, UTM params on
  // the originating page_url, or by tagging the lead directly.
  | "social"
  // Outbound prospected via natural-language ICP search (Apollo + LLM).
  // Distinct from "partner" (wholesale list) and "social" (inbound signal)
  // because there's no prior intent — the rep went out and found them. The
  // prompted search prompt + fit score get tagged for traceability so we
  // can audit which prompts produce conversion-worthy leads over time.
  | "prospected"

export type LeadPriority = "high" | "medium" | "low"

// Why a lead was removed from the active funnel (set when status → "archived").
// Powers the lead-quality KPI: "score value AND whether kept or removed" — the
// reason is the interesting half (it's the feedback loop for tuning the ICP /
// scorer). Optional everywhere: leads archived before this field exists, or
// archived without a stated reason, simply have none.
export type LeadDisqualifiedReason =
  | "low_score" // ICP fit score too low to pursue
  | "not_a_fit" // wrong industry / archetype / no real fit for what we sell
  | "bad_info" // unreachable or wrong data (no/invalid email, wrong contact)
  | "other" // anything else — free text captured in disqualified_reason_note

export const LEAD_DISQUALIFIED_REASON_LABELS: Record<LeadDisqualifiedReason, string> = {
  low_score: "Low score",
  not_a_fit: "Not a fit",
  bad_info: "Bad info",
  other: "Other",
}

// Legacy reason values (pre-2026-07 taxonomy) kept for display continuity on
// leads archived before the taxonomy was simplified. Not offered in the picker.
export const LEGACY_DISQUALIFIED_REASON_LABELS: Record<string, string> = {
  out_of_icp: "Out of ICP",
  excluded_geo: "Excluded geography (EU/UK/CA)",
  no_email: "No usable email",
  duplicate: "Duplicate",
  wrong_title: "Not a decision-maker",
  no_fit_unspecified: "Poor fit (unspecified)",
}

// Append-only activity log entry on a Lead — powers the drawer timeline so a
// rep can see what's happened (drafted, sent, status changes, engagement)
// rather than just the current state. Events accrue from rollout forward.
export type LeadActivityType =
  | "created"
  | "status_changed"
  | "draft_generated"
  | "outreach_sent"
  | "followup_set"
  | "converted"
  | "discovery_scheduled"
  | "researched"
  | "email_opened"
  | "email_clicked"
  | "reply_received"
  | "note"

export interface LeadActivityEvent {
  id: string
  type: LeadActivityType
  at: string // ISO timestamp
  actor?: string // who/what triggered it (rep email, "system")
  detail?: string // short human-readable detail, e.g. "new → contacted"
  body?: string // longer captured content, e.g. an inbound reply's text
}

export type LeadPlatform =
  | "434 Media"
  | "TXMX"
  | "VemosVamos"
  | "DevSA"
  | "MilCity"

// AI research attached to a lead — web-grounded company context + ICP-fit
// rationale produced by the gateway search model. REVIEW-ONLY: stored in its
// own field and shown as a card; it never overwrites canonical lead fields.
// `suggestedCountry` in particular is a *suggestion* a human confirms — it is
// never auto-applied, because the EU/UK/CA compliance gate depends on accurate
// country data (see project_434media_compliance).
export interface LeadResearchSource {
  url: string
  title?: string
}

export interface LeadResearch {
  summary: string
  fitRationale: string
  /** Model's read of the HQ country — a suggestion for the rep, NOT applied. */
  suggestedCountry?: string
  sources: LeadResearchSource[]
  generatedAt: string
  model: string
  generatedBy?: string
}

export interface LeadScoreBreakdown {
  geography?: number
  industry?: number
  title?: number
  event?: number
  engagement?: number
  sponsor?: number
}

// ICP fit grade — canonical Canva rubric, A+/A/B/C/D on the 0–100 fit score.
export type IcpGrade = "A+" | "A" | "B" | "C" | "D"

// Per-dimension raw points behind the ICP fit score. Core dims (industry,
// location, companySize) always present; extended dims (funding/growth/event)
// present only when their data is. See lib/icp/rubric.ts.
/** One outbound cohort a lead matches (see lib/prospecting/cohort-match.ts). */
export interface LeadCohortMatch {
  key: string
  letter?: string
  name: string
  /** "industry": a listed industry; "size": inside a size band. */
  via: "industry" | "size"
  /** The band, when matched by size. */
  band?: string
}

export interface IcpFitBreakdown {
  industry?: number
  location?: number
  companySize?: number
  fundingStage?: number
  growthStage?: number
  eventActivity?: number
}

// 3-email outreach sequence (the PDF's Email 1/2/3). Hybrid model: the rep
// confirms all three drafts upfront, then a cron auto-sends each step on the
// 0/+4/+5-business-day cadence, re-checking consent + stop conditions before
// each send. One active sequence per lead. See the outreach-sequence playbook (434-context).
export interface OutreachSequenceStep {
  n: 1 | 2 | 3
  subject: string
  body: string
  sent_at?: string
  resend_email_id?: string
}

export type OutreachSequenceStatus = "active" | "paused" | "completed" | "stopped"

export type OutreachSequenceStopReason =
  | "replied"
  | "engaged"
  | "converted"
  | "archived"
  | "opted_out"
  // A cold (prospected or partner) lead that can't be confirmed as in the United States
  // (master 5.3; lib/prospecting/scorer.ts coldOutreachGateForLead).
  | "jurisdiction"
  // The person was moved to the Lookup (TSK-117; lib/outbound-gates.ts lookupWall). Restore them to send again.
  | "in_lookup"
  // The address belongs to a personal contact, who is never written to from here (lib/core-model/consent.ts canEmail).
  | "personal_contact"
  | "manual"
  | "completed"

export interface OutreachSequence {
  status: OutreachSequenceStatus
  /** All three steps, rep-approved at enroll time. */
  steps: OutreachSequenceStep[]
  /** Next step to send (null once the sequence is done). */
  next_step: 1 | 2 | 3 | null
  /** ISO date the cron acts on for the next step. */
  next_send_at?: string
  enrolled_at: string
  enrolled_by: string
  stopped_reason?: OutreachSequenceStopReason
  /** Held while a step is being sent; see lib/outreach-claim.ts. */
  claim?: { step: number; claimed_at: string; run_id: string } | null
  /** Set when a run found a claim that never settled: the step may have been
   *  sent, so the sequence was paused rather than retried. */
  needs_review?: { step: number; claimed_at: string; flagged_at: string } | null
}

export interface Lead extends BaseRecord {
  // Contact
  name: string
  company: string
  title?: string
  email: string
  phone?: string
  linkedin?: string

  // Qualification
  source: LeadSource
  industry?: string
  location?: string
  /**
   * ISO 3166-1 alpha-2, set when a prospected lead is approved (Apollo's
   * country, confirmed as the United States by the cold-outreach gate in
   * lib/prospecting/scorer.ts). Absent on inbound leads and on leads prospected
   * before it existed; the gate then reads `location`.
   */
  country?: string
  platform?: LeadPlatform

  // Scoring (computed inline on every write)
  score: number
  priority: LeadPriority
  score_breakdown: LeadScoreBreakdown

  // ICP fit (canonical rubric) — company-level FIT, 0–100, travels prospect →
  // lead → opportunity unchanged. The legacy `score` mirrors this during the
  // transition; `intent_*` holds signals relocated out of fit (engagement,
  // sponsor, event-source). See lib/icp/rubric.ts + the Step 2 playbook (434-context);
  // the base ICP the translator reads is icp_base/base in Firestore.
  icp_fit_score?: number
  icp_grade?: IcpGrade
  icp_breakdown?: IcpFitBreakdown
  // Set when the ICP fit could not place the lead in a cohort because its size
  // is unknown (no revenue, no employee count): Industry is left out of the fit
  // and the lead is marked for review instead of scored as no-fit. Holds why.
  // Computed on every write (next-434media#63).
  icp_review?: string | null
  // Every outbound cohort (icp_cohorts) the lead matches, and how: the founder
  // picks the pitch at lead approval from this list. Computed on every write
  // (next-434media#63).
  icp_cohorts?: LeadCohortMatch[]
  intent_score?: number
  intent_breakdown?: { engagement?: number; sponsor?: number; event?: number }

  // Company headcount (Apollo estimated_num_employees on prospected leads).
  // Feeds the Company Size fit dimension; absent on inbound leads (size = 0).
  employee_count?: number

  // Annual revenue in USD (Apollo annual_revenue on prospected leads). Feeds the
  // Funding Stage fit dimension as a maturity proxy; absent → dimension not scored.
  annual_revenue?: number

  // Workflow
  status: LeadStatus
  assigned_to?: string

  // Removal reason — set when a lead is archived (status → "archived"). Drives
  // the kept-vs-removed breakdown on the Funnel KPI surface. See
  // LeadDisqualifiedReason. Cleared if a lead is ever restored to the funnel.
  disqualified_reason?: LeadDisqualifiedReason
  // Free-text detail when disqualified_reason === "other". Cleared on restore.
  disqualified_reason_note?: string

  // Outreach
  outreach_draft?: string
  draft_generated_at?: string
  last_contacted_at?: string
  next_followup_date?: string

  // Discovery call booked/held (the Discovery funnel stage). Powers the
  // "Time to Discovery Call" velocity KPI and the Discovery stage in funnel.ts.
  // Rep-set (YYYY-MM-DD).
  discovery_call_at?: string

  // 3-email sequence — rep-confirmed drafts, cron auto-sent. Managed by the
  // sequence route + cron, not the generic PATCH. See the outreach-sequence playbook (434-context).
  outreach_sequence?: OutreachSequence

  // Resend tracking
  resend_email_id?: string
  // Every Resend email id ever sent to this lead. `resend_email_id` holds only
  // the latest (overwritten each send); this array preserves the full history so
  // opens/clicks on an earlier send still match. Matched via array-contains.
  resend_email_ids?: string[]
  email_opens: number
  email_clicks: number

  // Classification
  tags?: string[]
  notes?: string

  // Append-only activity log (newest events pushed last). Optional — leads
  // created before this feature simply have none.
  activity?: LeadActivityEvent[]

  // AI research (web-grounded). Review-only; see LeadResearch.
  research?: LeadResearch

  // Provenance
  created_by?: string
  enriched_at?: string

  // Conversion link (set when promoted to crm_clients)
  converted_to_client_id?: string
  converted_at?: string

  // Origin link — set when this Lead was created via promotion from an
  // audience-side record (partner_list_members, event_registrations,
  // email_signups, contact_forms) or sourced directly from Apollo. Lets the
  // CRM show "from Alamo Angels list, promoted 2026-04-15" provenance and
  // gives the audience-side surface a backlink to the active Lead.
  origin_ref?: {
    collection:
      | "partner_list_members"
      | "event_registrations"
      | "email_signups"
      | "contact_forms"
      | "apollo"
    id: string
    promoted_at: string
  }
}

/**
 * Shape accepted by the create-lead API. Score, priority, breakdown, status,
 * and engagement counters are server-computed and not accepted from the client.
 */
export type LeadCreateInput = Omit<
  Lead,
  | "id"
  | "created_at"
  | "updated_at"
  | "score"
  | "priority"
  | "score_breakdown"
  | "icp_fit_score"
  | "icp_grade"
  | "icp_breakdown"
  | "icp_review"
  | "icp_cohorts"
  | "intent_score"
  | "intent_breakdown"
  | "email_opens"
  | "email_clicks"
  | "enriched_at"
  | "resend_email_id"
  | "outreach_sequence"
  | "converted_to_client_id"
  | "converted_at"
  | "status"
> & {
  // Status defaults to "new" if omitted (most public form submissions).
  status?: LeadStatus
}

/**
 * Shape accepted by the update-lead API. All fields optional; server recomputes
 * score on every write so editors can't skew it.
 */
export type LeadUpdateInput = Partial<
  Omit<
    Lead,
    | "id"
    | "created_at"
    | "score"
    | "priority"
    | "score_breakdown"
    | "icp_fit_score"
    | "icp_grade"
    | "icp_breakdown"
    | "icp_review"
    | "icp_cohorts"
    | "intent_score"
    | "intent_breakdown"
    | "enriched_at"
  >
>

// Type for CRM Dashboard Stats
export interface CRMDashboardStats {
  totalClients: number
  activeClients: number
  totalOpportunities: number
  pipelineValue: number
  closedWonCount: number
  closedWonValue: number
  tasksToday: number
  tasksOverdue: number
  conversionRate: number
}

// Type for Pipeline View
export interface PipelineColumn {
  stage: OpportunityStage
  label: string
  color: string
  opportunities: Opportunity[]
  totalValue: number
}

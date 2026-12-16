import type { NextOwner } from "@/lib/next-owner"

// CRM Types & Constants

export interface CRMTag {
  id: string
  name: string
  color?: string
  created_at: string
  updated_at: string
}

export interface DashboardStats {
  totalClients: number
  activeClients: number
  totalOpportunities: number
  pipelineValue: number
  closedWonCount: number
  closedWonValue: number
  closedLostRevenue: number
  tasksToday: number
  tasksOverdue: number
  conversionRate: number
  // Brand-specific stats
  brandStats: {
    brand: string
    totalPitched: number
    wonRevenue: number
    lostRevenue: number
    activeOpportunities: number
  }[]
  // Monthly revenue for chart
  monthlyRevenue: {
    month: string
    value: number
  }[]
}

export interface PipelineColumn {
  stage: string
  label: string
  color: string
  opportunities: Opportunity[]
  totalValue: number
}

export interface Opportunity {
  /** Short reference for people, e.g. "OPP-1045" (lib/record-refs.ts). Display and lookup only. */
  ref?: string
  /** Where a promoted record came from, e.g. "PRJ-205". */
  from_ref?: string
  id: string
  name: string
  description?: string
  client_id?: string
  client_name?: string
  stage: string
  probability?: number
  value?: number
  expected_close_date?: string
  owner_name?: string
  created_at: string
  updated_at: string
}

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

export interface Client {
  /** Short reference for people, e.g. "OPP-1045" (lib/record-refs.ts). Display and lookup only. */
  ref?: string
  /** Where a promoted record came from, e.g. "PRJ-205". */
  from_ref?: string
  id: string
  name: string  // Primary contact name (for backwards compatibility)
  company_name?: string
  department?: string  // For large clients with multiple departments (e.g., "Marketing", "HR", "IT")
  email?: string  // Primary contact email (for backwards compatibility)
  phone?: string  // Primary contact phone (for backwards compatibility)
  contacts?: ClientContact[]  // Additional contacts
  status: string
  source?: string  // Lead source: web, cold_call, event, inbound_call, referral, warm_intro
  tags?: string[]  // CRM tags for categorization and filtering
  is_opportunity?: boolean  // Whether to show in pipeline/opportunities view
  opportunity_id?: string  // ID of linked opportunity (when this is a contact linked to an opportunity)
  client_id?: string  // On an opportunity row: FK to its parent client row (the won/active account)
  disposition?: Disposition  // Opportunity stage: pitched, closed_won, closed_lost
  doc?: DOC  // Degree of Confidence: 25, 50, 75, 90 (percentage probability)
  industry?: string  // Deprecated: use brand instead
  brand?: Brand  // Which brand this client is associated with
  website?: string
  address?: string
  city?: string
  state?: string
  zip_code?: string
  lead_source?: string
  assigned_to?: string
  lifetime_value?: number
  monthly_retainer?: number
  pitch_value?: number  // Value pitched to this client
  last_contact_date?: string
  next_followup_date?: string
  instagram_handle?: string
  linkedin_url?: string
  notes?: string
  title?: string  // Opportunity title
  web_links?: string[]  // Web links related to this opportunity
  docs?: string[]  // Document URLs (external or uploaded)
  is_archived?: boolean  // Whether this opportunity is archived (for closed won/lost older than 60 days)
  archived_at?: string  // Date when the opportunity was archived
  created_at: string
  updated_at: string
}

// Brand type
export type Brand = "434 Media" | "Vemos Vamos" | "DEVSA" | "Digital Canvas" | "TXMX Boxing" | "AIMSATX"

// Disposition (opportunity stage) type — the funnel's bottom half. These are the
// Opportunities kanban columns and MUST match the funnel stage names in
// lib/kpis/funnel.ts (Discovery → Proposal → Closed-Won, Closed-Lost = exit).
// Renamed from the legacy open/pitched vocabulary: open→discovery, pitched→proposal.
export type Disposition = "discovery" | "proposal" | "closed_won" | "closed_lost"

// DOC (Degree of Confidence) - stage probability values
export type DOC = "25" | "50" | "75" | "90" | "100"

// Disposition options for UI — the funnel-stage kanban columns, in order.
// Colors chosen to NOT conflict with brand colors (no purple, red, orange, or emerald).
export const DISPOSITION_OPTIONS: { value: Disposition; label: string; color: string }[] = [
  { value: "discovery", label: "Discovery", color: "#14b8a6" },  // Teal - entry stage
  { value: "proposal", label: "Proposal", color: "#0ea5e9" },    // Sky blue - active pitch
  { value: "closed_won", label: "Closed Won", color: "#22c55e" }, // Green - success (different from 434 Media emerald)
  { value: "closed_lost", label: "Closed Lost", color: "#64748b" }, // Slate gray - neutral/inactive
]

// DOC options for UI
export const DOC_OPTIONS: { value: DOC; label: string }[] = [
  { value: "25", label: "25%" },
  { value: "50", label: "50%" },
  { value: "75", label: "75%" },
  { value: "90", label: "90%" },
  { value: "100", label: "100%" },
]

// Brand Sales Goals (annual targets)
export interface BrandGoal {
  brand: Brand
  annualGoal: number
  color: string
  description: string
  // Optional: array of brands that share this goal (for combined tracking)
  includedBrands?: Brand[]
}

// Helper to check if a brand belongs to the 434 Media group (parent company).
// Digital Canvas is now tracked as its own standalone brand goal.
export function is434MediaGroup(brand: Brand | undefined): boolean {
  return brand === "434 Media"
}

// Brands that belong to the 434 Media parent company
export const MEDIA_434_BRANDS: Brand[] = ["434 Media"]

export const BRAND_GOALS: BrandGoal[] = [
  { brand: "TXMX Boxing", annualGoal: 1000000, color: "#000000", description: "FanOS Sports & Entertainment" },
  { brand: "Vemos Vamos", annualGoal: 250000, color: "#fc0000", description: "Bilingual Studio" },
  { brand: "DEVSA", annualGoal: 250000, color: "#c454f0", description: "Conferences and Workshops" },
  { brand: "434 Media", annualGoal: 250000, color: "#fa6400", description: "Parent Company" },
  { brand: "Digital Canvas", annualGoal: 250000, color: "#0d9488", description: "AI Builder Program + Workshops" },
]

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
  mentions?: string[]
}

// Current user interface
export interface CurrentUser {
  email: string
  name: string
  picture?: string
  role?: string
}

export interface Task {
  id: string
  /** Short reference for people, e.g. "OPP-1045" (lib/record-refs.ts). Display and lookup only. */
  ref?: string
  /** Where a promoted record came from, e.g. "PRJ-205". */
  from_ref?: string
  title: string
  description?: string
  assigned_to: string
  secondary_assigned_to?: string | string[]  // Can be single name or array of names for multi-select
  assigned_by?: string
  created_by?: string  // Who created the task (uneditable)
  brand?: Brand
  status: string
  priority: string
  due_date?: string
  completed_date?: string
  client_id?: string
  client_name?: string
  opportunity_id?: string
  is_opportunity?: boolean  // Whether to show in pipeline/opportunities view
  disposition?: Disposition  // Opportunity stage: pitched, closed_won, closed_lost
  doc?: DOC  // Degree of Confidence: 25, 50, 75, 90 (percentage probability)
  category?: string
  estimated_hours?: number
  actual_hours?: number
  tags?: string[]
  notes?: string
  web_links?: string[]
  attachments?: TaskAttachment[]
  comments?: TaskComment[]
  tagged_users?: string[]
  /** Who acts next (lib/next-owner.ts). Absent: the owner (`assigned_to`). */
  next_owner?: NextOwner
  // Social Media Calendar fields
  is_social_post?: boolean  // Whether this task is linked to social media calendar
  social_post_date?: string  // Scheduled date for social media post
  social_platforms?: SocialPlatform[]  // Which platforms this post is scheduled for
  created_at: string
  updated_at: string
}

export interface Toast {
  message: string
  type: "success" | "error" | "warning"
}

export interface MigrationTableStatus {
  tableName: string
  firestoreCollection: string
  recordCount: number
}

export interface MigrationResult {
  success: boolean
  dryRun: boolean
  summary: {
    tablesProcessed: number
    successCount: number
    errorCount: number
    totalRecordsMigrated: number
  }
  results: Array<{
    table: string
    collection: string
    recordCount: number
    status: string
    error?: string
  }>
}

export type ViewMode = "dashboard" | "pipeline" | "clients" | "tasks" | "social-calendar"

// Social Media Platform type
export type SocialPlatform = "instagram" | "youtube" | "tiktok" | "linkedin" | "facebook"

// ─── Content asset model ──────────────────────────────────────────────────────
// A content post's publishable media. Replaces the old flat `assets: string[]`.
// Legacy string URLs are normalized to Asset objects at read time (see
// firestore-crm.ts), so existing posts keep working without a data migration.

export type MediaKind = "image" | "video"

// Snapped to the nearest known social aspect ratio; "other" when it matches none.
// 9:16 = Reels/Shorts/TikTok, 1:1 = IG feed square, 4:5 = IG portrait,
// 16:9 = landscape video, 1.91:1 = LinkedIn/FB link.
export type AspectRatio = "9:16" | "1:1" | "4:5" | "16:9" | "1.91:1" | "other"

// How the asset entered the system — drives the provenance trail in review.
export type AssetSource = "upload" | "higgsfield" | "ai_gateway" | "canva"

// A generated/stored media asset persisted in the reusable library (crm_assets),
// independent of any content post. Extends Asset with library metadata so it can
// be browsed, downloaded, and reused across content posts / blog / feed.
export interface StoredAsset extends Asset {
  id: string
  title?: string
  created_by: string
  created_at: string
}

// Async generation job — the holder for a decoupled AI generation (currently
// video, which runs for minutes). The client polls it until status is terminal.
// Image generation is synchronous and returns an Asset directly (no job).
export type GenerationJobStatus = "pending" | "completed" | "failed"

export interface GenerationJob {
  id: string
  status: GenerationJobStatus
  kind: MediaKind
  model: string
  prompt: string
  asset?: Asset // set when completed
  error?: string // set when failed
  created_by: string
  created_at: string
  updated_at: string
}

export interface Asset {
  url: string
  kind: MediaKind
  // Auto-measured at upload (client-side). Optional so legacy/normalized assets
  // without metadata remain valid.
  width?: number
  height?: number
  aspectRatio?: AspectRatio
  durationSec?: number // video only
  // Which platforms this specific cut is meant for. Empty = applies to all the
  // post's target platforms (the common single-asset case).
  platforms?: SocialPlatform[]
  // Provenance.
  source?: AssetSource
  higgsfieldJobId?: string
  prompt?: string
  model?: string
  // Server-measured identity of a staged export (lib/content-exports.ts). The
  // publisher re-measures bytes itself; these let a reviewer and the approval
  // refer to exact files before a batch exists.
  sha256?: string
  bytes?: number
  canvaDesignId?: string
  canvaExportJobId?: string
  page?: number // 1-based page within the Canva design
}

// Calendar view mode for social calendar
export type CalendarViewMode = "day" | "week" | "month"

// Content Post Status type (for Social Calendar)
// ai_drafted: Higgsfield/AI output awaiting human triage (first state for
//   generated content; human-authored posts still start at to_do).
// rejected: a reviewer sent it back from needs_approval — distinct from the
//   working states so it's visibly flagged for rework.
export type ContentPostStatus = "ai_drafted" | "to_do" | "planning" | "in_progress" | "needs_approval" | "approved" | "rejected" | "scheduled" | "posted"

// Content Post Status options with colors for UI
// ai_drafted: purple (AI), planning/in_progress: neutral, needs_approval: amber,
// approved: blue, rejected: red, scheduled: yellow, posted: green
export const CONTENT_POST_STATUS_OPTIONS: { value: ContentPostStatus; label: string; color: string; bgColor: string; borderColor: string }[] = [
  { value: "ai_drafted", label: "AI Draft", color: "#7c3aed", bgColor: "bg-violet-50", borderColor: "border-violet-200" },
  { value: "to_do", label: "To Do", color: "#6b7280", bgColor: "bg-gray-50", borderColor: "border-gray-200" },
  { value: "planning", label: "Planning", color: "#6b7280", bgColor: "bg-gray-50", borderColor: "border-gray-200" },
  { value: "in_progress", label: "In Progress", color: "#6b7280", bgColor: "bg-gray-50", borderColor: "border-gray-200" },
  { value: "needs_approval", label: "Needs Approval", color: "#d97706", bgColor: "bg-amber-50", borderColor: "border-amber-200" },
  { value: "approved", label: "Approved", color: "#2563eb", bgColor: "bg-blue-50", borderColor: "border-blue-200" },
  { value: "rejected", label: "Rejected", color: "#dc2626", bgColor: "bg-red-50", borderColor: "border-red-200" },
  { value: "scheduled", label: "Scheduled", color: "#ca8a04", bgColor: "bg-yellow-50", borderColor: "border-yellow-200" },
  { value: "posted", label: "Posted", color: "#16a34a", bgColor: "bg-green-50", borderColor: "border-green-200" },
]

// Content Post interface (for Social Calendar - independent from Tasks)
export interface ContentPost {
  owned_meta?: { batchId: string; hash: string; started: boolean } | null
  owned_meta_revision?: number
  owned_meta_history?: boolean
  // Owner-reported publication outside the publisher; server-owned, blocks every publish path.
  owned_meta_external?: { by: string; at: string; evidence: string; links: string[] } | null
  // Set when the content pipeline found no usable story for a Generate request: a notice in Review, never a post.
  // It has no assets and no Canva design; the publisher, the decision route and export attachment refuse it.
  // Closing it ("Confirm no new content") records closed_at/closed_by and the board stops showing it; nothing is deleted.
  pipeline_outcome?: PipelineOutcome | null
  // Set by the content pipeline when it writes a draft: the photo each frame used, in frame order. ICYMI reuses it.
  pipeline_media?: PipelineMedia[]
  // Set by the content pipeline on every post it writes: the published brand-profile version it ran under
  // ("milcity@v1", lib/firestore-brand-profiles.ts). Optional; posts written before it have none.
  profile_version_id?: string
  // Set by the Create table's Run job (plan v11 Step 2): the row the post came from (its feed and Reels posts share it,
  // for Step 3's drawer), the format of its design, and the profile version Human+ wrote its copy under when that
  // differs from the one the design was filled under. Optional; other posts have none.
  create_row_id?: string
  create_format?: "feed" | "reels"
  copy_profile_version_id?: string
  // What the post's design was made from (template, card text, media), hashed by the Run job (Step 3 part 2): a re-run
  // with the same hash reuses the design, a different one makes a new design for the post. Optional.
  create_input_hash?: string
  // The row's card text the Run job filled the design with (Step 3 part 4): Replace media re-fills every size from the
  // templates with this text and new media. Optional; posts made before it have none (the drawer then sends the row
  // kept in the browser's Create table).
  create_text?: CreateText
  // What the row's media was when the design was filled (Step 3 part 5): a photo goes to Instagram and Facebook at 4:5
  // only. Optional; posts made before it have none, and then nothing is ruled out by it.
  create_media?: "photo" | "video"
  // A Create-table video checked against its clip (lib/content-pipeline/video-timing.ts): lengths, what was done (used
  // as it is, blank end cut, or held) and the SHA-256 of the file it describes. Approval needs it to name the post's
  // current video and carry no hold. Optional; posts made before it have none, and a video one then can't be approved
  // until it is made again.
  video_timing?: VideoTiming
  // A roundup's published cards, in order, after its cover (Step 4: ICYMI from the Create table). Refresh from Canva and
  // Replace media re-export the cover and put these after it again. Optional; only a roundup has them.
  roundup_slides?: RoundupSlide[]
  // The design's pages this post was attached from, when one design fills several formats by page (the drawer's attach
  // by link); Refresh from Canva exports the same pages. Optional; absent means every page.
  canva_pages?: number[]
  // Platforms the publisher doesn't post to (TikTok, YouTube Shorts, LinkedIn: plan v11.1 Step 3) are posted by hand
  // from the approved export; each hand post's live link is recorded here from the drawer. Optional; server-owned.
  hand_posts?: HandPost[]
  // Set when the publisher's connector created the post; requestId makes creation idempotent. source marks a post
  // the content pipeline created (only run.ts sets it); the pipeline adopts no other post for its request ids.
  intake?: { requestId: string; metaBrand: string; requestedBy: string; at: string; source?: "content-pipeline" }
  archived?: boolean
  /** When Delete archived it (ISO). Undo: clear `archived`. */
  archived_at?: string
  // Canva is the permanent creative source; the staged JPEG exports under
  // `assets` are references to it. export_fingerprint is the SHA-256 of the
  // ordered asset hashes, so an approval can name the exact files it covers.
  canva_design_id?: string
  export_fingerprint?: string
  export_staged_at?: string

  id: string
  user: string  // Assigned user (dropdown)
  date_created: string  // Hard-coded creation date
  platform?: ContentProperty | ""  // Platform/brand dropdown (the drawer's "Brand")
  status: ContentPostStatus
  title: string
  date_to_post?: string  // Scheduled post date
  notes?: string
  thumbnail?: string  // Uploaded thumbnail URL
  social_copy?: string  // The actual social media copy/text
  links: string[]  // Array of links
  assets: Asset[]  // Publishable media (image/video). Legacy string[] is
                   // normalized to Asset[] at read time — see firestore-crm.ts.
  tags?: string  // Text field for tags
  social_platforms: SocialPlatform[]  // Which social platforms (IG, TikTok, etc.)
  comments?: TaskComment[]  // Comments with tagging/notifications
  // Approve/reject audit trail — appended when a reviewer makes a decision.
  approvals?: ContentApproval[]
  // Posting record — set when an admin marks the post live (manual-assisted v1;
  // real per-platform publishing comes later). published_url is the live
  // permalink (IG/TikTok/etc.); posted_at is when it went out.
  published_url?: string
  posted_at?: string
  // AI generation tracking — set when a post is created via "Generate with AI".
  // generation_status mirrors the Higgsfield job; generation_request_id lets the
  // webhook/poll match the completed asset back to this post.
  generation_status?: "pending" | "completed" | "failed"
  generation_request_id?: string
  generation_model?: string
  generation_prompt?: string
  created_at: string
  updated_at: string
}

/**
 * The photo a content-pipeline post used, as the pipeline chose it: the exact image URL, its page, and its rights as
 * read then (license, credit, government status and any note the reviewer was asked to check). Server-owned: the
 * content-post routes' whitelists don't include it, unlike `links`, so ICYMI can reuse it as it was approved.
 */
export interface PipelineMedia {
  url: string
  pageUrl: string
  title: string
  license: string
  creator: string
  credit: string
  usGovernment: boolean
  date?: string
  rightsNote?: string
}

/** A Create row's card text and template, as the Run job filled them (ContentPost.create_text). */
/** See ContentPost.video_timing. */
export interface VideoTiming {
  clip_sec: number | null
  clip_audio: boolean | null
  export_sec: number | null
  final_sec: number | null
  action: "matched" | "trimmed" | "held"
  hold?: string
  sha256: string
  checked_at: string
}
export interface CreateText { brand: string; kind: string; headline: string; subHeadline: string; fields: Record<string, string>; /** A roundup's chosen published posts, in order. */ roundup?: string[] }
/** A published post's card that a roundup (ICYMI) carries after its cover, as it was posted (ContentPost.roundup_slides). */
export interface RoundupSlide {
  postId: string; url: string; title: string
  /** A card the run made for a video story (it had no still card): the key of the text and photo it was made from. */
  card?: { key: string; designId?: string }
}

export interface HandPost {
  platform: SocialPlatform
  url: string
  by: string
  at: string
  // The export set the person posted (the post's export_fingerprint when it was recorded).
  export_fingerprint: string
}

export interface PipelineOutcome {
  kind: "no_new_content"
  job_id: string
  reason: string
  tried: { title: string; url: string }[]
  closed_at?: string
  closed_by?: string
}

// One reviewer decision on a content post. The latest entry reflects the
// current approve/reject state; the array preserves the full history.
export interface ContentApproval {
  manifest_hash?: string
  manifest_revision?: number
  // A variation posted only by hand has no publisher manifest: its approval binds the exact export set instead.
  export_fingerprint?: string

  // sent_back: an approval withdrawn before anything went out (Send back to Review, Step 3 part 2); it covers nothing.
  decision: "approved" | "rejected" | "sent_back"
  by_name: string
  by_email: string
  note?: string  // required on reject, optional on approve
  at: string
}

// Social platform options with colors for UI
export const SOCIAL_PLATFORM_OPTIONS: { value: SocialPlatform; label: string; color: string; bgColor: string }[] = [
  { value: "instagram", label: "Instagram", color: "#E1306C", bgColor: "bg-pink-100" },
  { value: "youtube", label: "YouTube", color: "#FF0000", bgColor: "bg-red-100" },
  { value: "tiktok", label: "TikTok", color: "#000000", bgColor: "bg-gray-100" },
  { value: "linkedin", label: "LinkedIn", color: "#0077B5", bgColor: "bg-blue-100" },
  { value: "facebook", label: "Facebook", color: "#1877F2", bgColor: "bg-blue-100" },
]

// Status color mappings
export const STATUS_COLORS: Record<string, string> = {
  active: "bg-emerald-100 text-emerald-700 border-emerald-200",
  inactive: "bg-gray-100 text-gray-600 border-gray-200",
  prospect: "bg-blue-100 text-blue-700 border-blue-200",
  churned: "bg-red-100 text-red-700 border-red-200",
  on_hold: "bg-amber-100 text-amber-700 border-amber-200",
}

export const TASK_STATUS_COLORS: Record<string, string> = {
  not_started: "bg-gray-100 text-gray-600",
  in_progress: "bg-sky-100 text-sky-700",
  to_do: "bg-amber-100 text-amber-700",
  ready_for_review: "bg-cyan-100 text-cyan-700",
  completed: "bg-emerald-100 text-emerald-700",
  // Legacy statuses for backwards compatibility
  pending_review: "bg-cyan-100 text-cyan-700",
  on_hold: "bg-amber-100 text-amber-700",
  blocked: "bg-red-100 text-red-700",
  deferred: "bg-amber-100 text-amber-700",
}

// Brand options
export const BRANDS: Brand[] = ["434 Media", "Vemos Vamos", "DEVSA", "Digital Canvas", "TXMX Boxing", "AIMSATX"]

// A content post's Brand: the CRM brands plus MilCityUSA, which has content (the pipeline's drafts, the published
// MCU posts) but no Brand member. Added here rather than to Brand so opportunities, tasks and Brand Goals are
// unchanged; no stored value is renamed.
export type ContentProperty = Brand | "MilCityUSA"
export const CONTENT_PROPERTIES: ContentProperty[] = [...BRANDS, "MilCityUSA"]

// Shared owner map: maps assignee display names to Firestore task collection owners
// Used across task handlers to determine which collection a task belongs to
export const OWNER_MAP: Record<string, string> = {
  "Jake": "jake",
  "Jacob Lee Miles": "jake",
  "Marc": "marc",
  "Marcos Resendez": "marc",
  "Stacy": "stacy",
  "Stacy Ramirez": "stacy",
  "Stacy Carrizales": "stacy",
  "Jesse": "jesse",
  "Jesse Hernandez": "jesse",
  "Barb": "barb",
  "Barbara Carreon": "barb",
  "Nichole": "teams",
  "Nichole Snow": "teams",
}

// Get the Firestore collection owner key for a given assignee name
export function getTaskOwner(assigneeName: string): string {
  return OWNER_MAP[assigneeName] || "teams"
}

// Team members for tagging and assignment
// Full names from Airtable migration
// Note: This is a fallback list. Team members are now managed in Firestore (crm_team_members collection)
export const TEAM_MEMBERS = [
  { name: "Jacob Lee Miles", email: "jake@434media.com" },
  { name: "Marcos Resendez", email: "marcos@434media.com" },
  { name: "Stacy Carrizales", email: "stacy@434media.com" },
  { name: "Jesse Hernandez", email: "jesse@434media.com" },
  { name: "Barbara Carreon", email: "barb@434media.com" },
  { name: "Nichole Snow", email: "nichole@434media.com" },
]

// Cohort squad assignment (Digital Canvas program). Optional — undefined/null for
// non-cohort staff. Distinct from AdminRole (access) and from a painpoint vertical.
export type SquadKey = "domain" | "build" | "story_media" | "gtm" | "analytics"

// Display names track the squads-page roster. Keys stay stable (no data
// migration) — only the labels follow the program's current naming.
export const SQUAD_LABELS: Record<SquadKey, string> = {
  domain: "Underwriter Onboarding",
  build: "Builders",
  story_media: "Storytellers",
  gtm: "GTM",
  analytics: "Analytics",
}

// TeamMember type for Firestore. `name` stays the canonical display field; when
// firstName/lastName are set it's derived from them (server-side, on write).
export interface TeamMember {
  id: string
  name: string
  firstName?: string
  lastName?: string
  phone?: string
  squad?: SquadKey | null
  email: string
  isActive: boolean
  created_at: string
  updated_at: string
}

// Helper to normalize assignee names (maps short names to full names)
export function normalizeAssigneeName(name: string): string {
  if (!name) return "Unassigned"
  
  // Use lowercase for matching to handle all case variations
  const nameMapLower: Record<string, string> = {
    "jake": "Jacob Lee Miles",
    "jacob": "Jacob Lee Miles",
    "marc": "Marcos Resendez",
    "marcos": "Marcos Resendez",
    "jesse": "Jesse Hernandez",
    "barb": "Barbara Carreon",
    "barbara": "Barbara Carreon",
    "nichole": "Nichole Snow",
    "stacy": "Stacy Carrizales",
    "pm": "Unassigned",
    "teams": "Unassigned",
    "team": "Unassigned",
  }
  
  const lowerName = name.toLowerCase().trim()
  return nameMapLower[lowerName] || name
}

// Check if an assignee name is a valid full name (not a short name)
export function isValidAssigneeName(name: string): boolean {
  if (!name || name === "Unassigned") return true
  
  // All short/partial names that should be filtered out
  const shortNames = ["jake", "jacob", "marc", "marcos", "jesse", "barb", "barbara", "nichole", "stacy", "pm", "teams", "team"]
  return !shortNames.includes(name.toLowerCase().trim())
}

// Helper to parse a date string, handling YYYY-MM-DD format as local time
export function parseLocalDate(date: string): Date {
  // Check if the date is in YYYY-MM-DD format (from date input)
  // If so, parse it as local time to avoid timezone shifts
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const [year, month, day] = date.split("-").map(Number)
    return new Date(year, month - 1, day) // month is 0-indexed
  }
  // For ISO strings with time component, use the date as-is
  return new Date(date)
}

// Helper function to check due date status
export function getDueDateStatus(dueDate: string | undefined, status: string): "overdue" | "approaching" | "normal" | null {
  if (!dueDate || status === "completed") return null
  
  const now = new Date()
  now.setHours(0, 0, 0, 0) // Start of today
  const due = parseLocalDate(dueDate)
  due.setHours(0, 0, 0, 0) // Start of due date
  
  const diffDays = Math.ceil((due.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
  
  if (diffDays < 0) return "overdue"
  if (diffDays <= 3) return "approaching"
  return "normal"
}

// Helper to format currency
export function formatCurrency(value: number, compact = false): string {
  if (compact) {
    if (value >= 1000000) {
      // Show 1 decimal place for millions if not a round number
      const millions = value / 1000000
      return `$${millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(1)}M`
    }
    if (value >= 1000) {
      // Show 1 decimal place for thousands to avoid rounding (e.g., $2.5K instead of $3K)
      const thousands = value / 1000
      return `$${thousands % 1 === 0 ? thousands.toFixed(0) : thousands.toFixed(1)}K`
    }
  }
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(value)
}

// Helper to format date
// Handles YYYY-MM-DD format strings correctly to avoid timezone shifts
export function formatDate(date: string): string {
  if (!date) return "—"
  
  const parsedDate = parseLocalDate(date)
  return parsedDate.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  })
}

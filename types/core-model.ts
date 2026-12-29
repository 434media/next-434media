// The core data model, V1 item 4's first step (434-context `04 Build/434_Core_Data_Model_Spec.md`, approved
// 2026-11-13): Person, Organization, the Affiliation link and Activity, with the inbox as a view of untriaged
// activities. Old collections (`leads`, `crm_clients`, `contact_forms`, AIM `contact_submissions`) are read in
// at read time by lib/core-model/adapters.ts and never written; their identifiers and stored values stay as
// they are.

import type { IcpFitBreakdown, IcpGrade, LeadSource } from "./crm-types"

/** Contact → lead → customer. Lead is a stage, not a record. */
export type LifecycleStage = "contact" | "lead" | "customer"
export const LIFECYCLE_STAGES: LifecycleStage[] = ["contact", "lead", "customer"]

/** Roles replace separate tables (spec, "The link"). */
export type CoreRole = "client" | "vendor" | "contractor" | "partner" | "prospect" | "speaker" | "staff"
export const CORE_ROLES: CoreRole[] = ["client", "vendor", "contractor", "partner", "prospect", "speaker", "staff"]

/**
 * Where a record first came from. The lead sources keep their stored values, so the cold-outreach gate in
 * lib/prospecting/scorer.ts (keyed on `source`, `COLD_LEAD_SOURCES`) reads a Person exactly as it reads a lead.
 */
export type CoreSource = LeadSource | "google_contacts"
export const CORE_SOURCES: CoreSource[] = [
  "event",
  "web",
  "manual",
  "newsletter",
  "referral",
  "partner",
  "social",
  "prospected",
  "google_contacts",
]

/**
 * Who may see a record. `business` (the default) is any admin; `restricted` is full admins only; `private` is the
 * founder only (`ADMIN_FOUNDER_EMAIL`, lib/founder-guard.ts), the tier his personal contacts carry (spec, "Personal
 * or business"; interface contract 1.5 §2).
 */
export type Visibility = "business" | "restricted" | "private"
export const VISIBILITIES: Visibility[] = ["business", "restricted", "private"]

/** Whether a Person is a business contact or one of the founder's personal contacts. Personal is always `private`. */
export type Relationship = "business" | "personal"
export const RELATIONSHIPS: Relationship[] = ["business", "personal"]

/** A date as Google holds it: any part may be missing (a birthday with no year). */
export interface AddressBookDate {
  year?: number
  month?: number
  day?: number
}

/**
 * A Google contact, under Google's own meanings. The CRM keeps the name, emails, phones, job title and labels, and
 * nothing else (the founder's rule of 2026-12-28; `businessDetailsOnly` in lib/core-model/address-book.ts). The fields
 * marked "not kept" are empty on everything written since: a record in the Lookup, or one not trimmed yet
 * (lib/core-model/contact-trim.ts), may still hold them from before. The CRM's own fields (stage, roles, relationship,
 * visibility, consent) sit on the Person beside it.
 */
export interface AddressBook {
  name: { given?: string; family?: string; middle?: string; prefix?: string; suffix?: string }
  /** Not kept. */
  nicknames: string[]
  /** Emails and phones stay lists, as in Google, with Google's type ("home", "work", a custom label). */
  emails: Array<{ value: string; type?: string }>
  phones: Array<{ value: string; type?: string }>
  /** Not kept. */
  addresses: Array<{
    formatted?: string
    street?: string
    extended?: string
    po_box?: string
    city?: string
    region?: string
    postal_code?: string
    country?: string
    country_code?: string
    type?: string
  }>
  /** Not kept. */
  birthday?: AddressBookDate & { text?: string }
  /** Not kept. */
  events: Array<{ date: AddressBookDate; type?: string }>
  /** Not kept. */
  urls: Array<{ value: string; type?: string }>
  /** Not kept. */
  relations: Array<{ person: string; type?: string }>
  /** Not kept. */
  custom_fields: Array<{ key: string; value: string }>
  /** Google's "Notes" (biographies). Not kept, and never a Person's own `notes`. */
  notes?: string
  /** Contact group names, read from Google; the "Business" label decides `relationship` on arrival. */
  labels: string[]
  /** Not kept. */
  photo_url?: string
  /** The job title, which fills the Person's `title`. `name` and `department` are not kept: the founder uses the phone's
   *  company field for private notes, so it never makes an Organization either (lib/core-model/company-rule.ts). */
  organizations: Array<{ name?: string; title?: string; department?: string }>
}

/** The address-book fields the CRM and the phone both hold, merged by latest edit wins (`organizations`: the job title). Labels are Google's alone. */
export const ADDRESS_BOOK_FIELDS = ["name", "emails", "phones", "organizations"] as const
export type AddressBookField = (typeof ADDRESS_BOOK_FIELDS)[number]

/** The link to the founder's Google contact. */
export interface GoogleLink {
  /** People API `resourceName`, e.g. "people/c123". */
  resource_name: string
  /** The etag of the copy last read: the same etag means nothing changed on the phone. */
  etag: string
  /** The contact's CONTACT source (id and etag), as Google gave it. */
  contact_source?: { id: string; etag: string }
  /** Google's own update time for the contact, from the last read. */
  update_time?: string
  /** The address book as Google last held it: the base for telling who changed what (latest edit wins). */
  snapshot: AddressBook
  synced_at: string
  /** Set when the contact was deleted in Google. The Person is never deleted for it. */
  deleted_at?: string
}

export type ConsentStatus = "granted" | "none" | "withdrawn"

/** Why a channel's consent is what it is. */
export type ConsentBasis =
  | "requested_contact" // wrote to us through a form and asked to hear back
  | "subscribed" // signed up for a newsletter
  | "registered" // registered for an event
  | "none" // no consent given (prospected, partner list, address book, hand-entered)
  | "withdrawn" // unsubscribed or asked us to stop

export interface ChannelConsent {
  status: ConsentStatus
  basis: ConsentBasis
  /** The source the consent came from. */
  source: CoreSource
  /** ISO time it was granted or withdrawn; empty for `none`. */
  at: string
}

/** Consent lives on the Person, per channel (spec rule 2). Suppression is read from `email_suppression`. */
export interface PersonConsent {
  email: ChannelConsent
}

/**
 * Why a record is in the Lookup (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The Lookup"):
 *   not-tied     the cleanup found nothing that ties it to 434's work;
 *   personal     one of the founder's personal contacts;
 *   phone-note   an Organization made from the phone's company field, which the founder uses for notes;
 *   removed      a person removed it (TSK-116's remove, through the connector or the admin);
 *   marked       the founder marked it Move.
 */
export type LookupReason = "not-tied" | "personal" | "phone-note" | "removed" | "marked"
export const LOOKUP_REASONS: LookupReason[] = ["not-tied", "personal", "phone-note", "removed", "marked"]

/** Which path set the mark: the founder's Cleanup screen, the admin's Remove, or the 434 connector. */
export type LookupVia = "cleanup" | "admin" | "connector"
export const LOOKUP_VIAS: LookupVia[] = ["cleanup", "admin", "connector"]

/** A link the move ended, as it was before, so a restore reopens it. */
export interface LookupEndedLink {
  id: string
  person_id: string
  organization_id: string
  role: AffiliationRole
  title?: string
}

/**
 * The Lookup mark (TSK-117, shared with TSK-116's remove). A record carrying it is out of the CRM: every CRM view,
 * Ask, Polí, outreach and the company lookup leave it out, and the Lookup view shows it. Nothing else about the record
 * changes, so a restore clears the mark and the record is back exactly as it was. A mark is never set or cleared by
 * the phone sync, the company lookup or any other automation: only a person's click (lib/core-model/lookup-move.ts).
 */
export interface LookupMark {
  /** When it was set (ISO). */
  at: string
  /** Who set it: the signed-in person's address. */
  by: string
  reason: LookupReason
  via: LookupVia
  /** The cleanup run that moved it, so a whole run can be undone (`crm_cleanup_runs/<run_id>`). */
  run_id?: string
  /** The assistant that acted on the person's instruction, for a mark set through the connector (TSK-116). */
  assistant?: string
  /** What the move changed besides the mark, so a restore puts the record back exactly as it was. */
  before: {
    /** Links the move ended (`active: true` before). A restore reopens them. */
    ended_links: LookupEndedLink[]
    /** A note Activity the move wrote (kept on restore, as history). */
    note_activity_id?: string
  }
}

/**
 * Left on a record an add run brought back from the Lookup (TSK-117), written in the same write that cleared its mark.
 * `mark` is the mark as it was, so undoing the run puts the record back in the Lookup exactly as it had been. `at` equals
 * the record's `updated_at` until something else changes it, which is how Undo tells a record someone has edited since.
 */
export interface LookupRestoredBy {
  run_id: string
  at: string
  mark: LookupMark
}

/** A pointer to the old record a core record was read from. */
export interface LegacyRef {
  /** e.g. "leads", "crm_clients", "contact_forms", "aimsatx/contact_submissions" */
  collection: string
  id: string
}

export interface Person {
  id: string
  name: string
  /** Normalized (trimmed, lower-case). The first is the primary. One Person per email. */
  emails: string[]
  phones: string[]
  title?: string
  lifecycle_stage: LifecycleStage
  roles: CoreRole[]
  consent: PersonConsent
  /** Source of first touch. */
  source: CoreSource
  /** ISO 3166-1 alpha-2 where known (a cold-gate input). */
  country?: string
  /** Free text, e.g. "San Antonio, TX" (a cold-gate input). */
  location?: string
  visibility: Visibility
  /** `personal` is the founder's own contact and is always `private`. Missing reads as `business`. */
  relationship: Relationship
  /** Typed in the CRM. A note on the phone never fills it (the founder's rule of 2026-12-28). */
  notes?: string
  added_by?: string
  /** What the CRM keeps of the Google contact, for a Person synced with the founder's address book. */
  address_book?: AddressBook
  /** When a person last edited an address-book field in the CRM (latest edit wins against Google's time). */
  address_book_edited_at?: string
  google?: GoogleLink
  legacy_refs: LegacyRef[]
  /**
   * The read-time ids (e.g. `client-contact:<client>:<contact>`, `lead:<id>`) this stored record replaces. A Person read
   * from an old collection is saved here when someone edits it; the read path then shows this record in its place.
   * The old collection is never written.
   */
  supersedes?: string[]
  /**
   * The Cleanup run that saved this record (TSK-117): a move's copy of one read from an old list, or a person an add run
   * made. A run that stopped finds what it saved by it, and Undo knows an add by it.
   */
  saved_by_run?: string
  /** Set when an explicit merge absorbed this Person into another. The record is kept, never deleted. */
  merged_into?: string
  /** Set while the Person is in the Lookup (TSK-117): out of the CRM, kept whole, restorable. Absent in the CRM. */
  archived?: LookupMark
  /** The add run that last brought the Person back from the Lookup, and the mark it cleared. */
  restored_by_run?: LookupRestoredBy
  /** True when this Person is read from an old collection and has no stored record yet. */
  read_only?: boolean
  created_at: string
  updated_at: string
}

export interface Organization {
  id: string
  name: string
  /** Website domain, lower-case, no `www.`. Organizations are matched on it. */
  domain?: string
  roles: CoreRole[]
  industry?: string
  location?: string
  employee_count?: number
  annual_revenue?: number
  // Fit is scored here, because the rubric scores the company (lib/icp/rubric.ts).
  icp_fit_score?: number
  icp_grade?: IcpGrade
  icp_breakdown?: IcpFitBreakdown
  icp_review?: string | null
  scored_at?: string
  /** Vendor role: what they do and what they charge, free text for now. */
  capabilities?: string
  rates?: string
  /**
   * The company lookup (V1 item 4, "Then the company lookup"): set once a domain has been looked up, so it is never
   * looked up twice. Absent until then.
   */
  company_lookup?: CompanyLookupMark
  /** True for 434's own company (lib/core-model/identity.ts, OWN_DOMAINS): never a prospect or client, never scored. */
  own?: boolean
  visibility: Visibility
  legacy_refs: LegacyRef[]
  /** The read-time ids this stored record replaces (as on Person). */
  supersedes?: string[]
  /** The Cleanup run that saved this record (as on Person). */
  saved_by_run?: string
  merged_into?: string
  /** Set while the Organization is in the Lookup (TSK-117). Its people are not moved with it. */
  archived?: LookupMark
  /** The add run that last brought it back from the Lookup (as on Person). */
  restored_by_run?: LookupRestoredBy
  read_only?: boolean
  created_at: string
  updated_at: string
}

/**
 * The company lookup's record on an Organization: where the facts came from and when. `pending` holds the domain
 * while a lookup is in flight; `error` (Apollo failed, no credit spent) may be retried by a later run. `matched`,
 * `no_match` and `mismatch` are final: the domain is not looked up again.
 */
export interface CompanyLookupMark {
  status: "pending" | "matched" | "no_match" | "mismatch" | "error"
  source: "apollo"
  at: string
  /** Credits this domain's lookup spent: 1 on a match (Apollo charges per matched person), else 0. */
  credits: number
  apollo_organization_id?: string
  /** The fields the lookup filled. A field already set by a person is never overwritten. */
  filled?: string[]
  error?: string
}

/**
 * The role on an Affiliation: one of 434's relationship roles, or `works_at` when the link only records where the
 * person works (a company and title from the address book), with no relationship to 434 implied.
 */
export type AffiliationRole = CoreRole | "works_at"
export const AFFILIATION_ROLES: AffiliationRole[] = [...CORE_ROLES, "works_at"]

/** Person ⟷ Organization with a role. The role lives on the link, not the person. */
export interface Affiliation {
  id: string
  person_id: string
  organization_id: string
  role: AffiliationRole
  title?: string
  active: boolean
  /** The Cleanup add run that made this link (as on Person). */
  saved_by_run?: string
  read_only?: boolean
  created_at: string
  updated_at: string
}

export type ActivityType =
  | "form_submission"
  | "prospect_found"
  | "email"
  | "meeting"
  | "note"
  | "google_contact"
  /** A change to address-book fields, keeping the value that was overwritten (latest edit wins). */
  | "address_book_change"
  /** A person's edit of a Person or Organization in the CRM, with each field's value before and after. */
  | "record_edit"
export const ACTIVITY_TYPES: ActivityType[] = [
  "form_submission",
  "prospect_found",
  "email",
  "meeting",
  "note",
  "google_contact",
  "address_book_change",
  "record_edit",
]

/**
 * Which send or receive path a message came through (lib/core-model/messages.ts). One value per path, so a message
 * record says where it came from without reading the code.
 */
export type MessagePath =
  | "contact_form_reply"
  | "contact_form_bulk_ack"
  | "lead_outreach"
  | "outreach_sequence"
  | "sequence_reply"
  | "broadcast"
  | "brand_share"
  | "call_request"
  /** A reply the person's own assistant sent from their own Gmail on their instruction (434 connector, Polí slice 2). */
  | "assistant_reply"
export const MESSAGE_PATHS: MessagePath[] = [
  "contact_form_reply",
  "contact_form_bulk_ack",
  "lead_outreach",
  "outreach_sequence",
  "sequence_reply",
  "broadcast",
  "brand_share",
  "call_request",
  "assistant_reply",
]

/** An attachment is kept as a link to the file, never the file (founder guardrail 2, 2026-11-14). */
export interface MessageAttachment {
  filename: string
  /** Where the file lives (https). The bytes are never stored on the record. */
  url: string
  content_type?: string
  size?: number
}

/**
 * A broadcast is one record: the body once, with the list of who it went to in `to` (founder guardrail 1). The parts
 * of the body that differ per person are stored as placeholders, named here.
 */
export interface MessageBroadcast {
  label?: string
  /** Everyone it was sent to. Equals `to.length` unless the list overflowed into `crm_message_recipients` parts. */
  recipient_count: number
  /** Parts of the recipient list stored beside the record when it is too long for one document. 0 when none. */
  recipient_parts: number
  /** Placeholders in the stored body that were filled in per recipient, e.g. "{{first_name}}". */
  personalized: string[]
}

/** The full envelope of a sent or received email. The CRM keeps the full text (V1 item 4). */
export interface ActivityEmail {
  direction: "sent" | "received"
  from: string
  to: string[]
  cc: string[]
  subject: string
  /** The provider's message id (Resend or Gmail), or the broadcast's run id. */
  message_id?: string
  /** "gmail" for a reply the person's own assistant sent from their Gmail (path `assistant_reply`). */
  provider?: "resend" | "gmail"
  reply_to?: string
  /** The path that sent or received it. */
  path?: MessagePath
  /** The HTML part, when the message had one. The plain text is the Activity's `body`. */
  html?: string
  attachments?: MessageAttachment[]
  broadcast?: MessageBroadcast
  /**
   * What was deliberately left out of the stored copy, and why (a bearer link's token, an HTML part too large for one
   * record). Empty when the stored copy is the message as sent.
   */
  redactions?: string[]
}

/** Who the activity is about, as it arrived, before matching. */
export interface ActivityContact {
  name?: string
  email?: string
  phone?: string
  company?: string
  title?: string
  website?: string
  location?: string
  country?: string
}

/**
 * Every touch, written once and never edited. `triaged` is derived: true when a triage record exists for the
 * activity (or, for an old contact form, when it was already handled in the old inbox).
 */
export interface Activity {
  id: string
  type: ActivityType
  source: CoreSource
  /** Which site or channel, e.g. "434Media", "AIM". */
  channel?: string
  occurred_at: string
  contact: ActivityContact
  person_id?: string
  organization_id?: string
  opportunity_id?: string
  job_id?: string
  summary: string
  /** The full text. Never truncated. */
  body?: string
  email?: ActivityEmail
  legacy_ref?: LegacyRef
  created_by?: string
  /**
   * Who may see the activity on its own, before it is linked to a Person (a phone arrival is `private`). An activity
   * linked to a Person is also hidden whenever that Person is. Missing reads as `business`.
   */
  visibility?: Visibility
  /** The relationship an arrival is proposed with: a phone arrival is `personal`, a "Business"-labeled one `business`. */
  relationship?: Relationship
  /** Read time only: what the CRM would keep of an address-book arrival still waiting in the inbox. Never stored. */
  address_book?: AddressBook
  /** For an address-book change: the values before and after, by field. */
  change?: { field: string; before: unknown; after: unknown; winner: "crm" | "google" }[]
  /** Derived at read time; never stored on the activity. */
  triaged: boolean
  /**
   * Read time only, never stored: an arrival still waiting in the inbox whose sender is in the Lookup. It stays in the
   * inbox, unlinked from the Person, so new mail is never hidden; saving or promoting it is refused until a person
   * restores the sender, and dismissing it is allowed (TSK-117; nothing leaves the Lookup on its own).
   */
  in_lookup?: boolean
  read_only?: boolean
  created_at: string
}

export type TriageDecision = "promote" | "save" | "dismiss"
export const TRIAGE_DECISIONS: TriageDecision[] = ["promote", "save", "dismiss"]

export interface TriageRecord {
  /** The activity id. */
  id: string
  decision: TriageDecision
  by: string
  at: string
  person_id?: string
  lead_id?: string
  /**
   * What the triage changed, so it can be undone for a short while (lib/core-model/service.ts undoTriage): whether it
   * created the Person, the Person's stage and relationship before it, whether it created the lead, and the
   * relationship the arrival came with. Missing on a record written before undo existed: those are never undone.
   */
  undo?: TriageUndo
}

export interface TriageUndo {
  person_created: boolean
  person_before?: { lifecycle_stage: LifecycleStage; relationship: Relationship; visibility: Visibility }
  lead_created: boolean
  arrival_relationship: Relationship
  /** The decision put the Person in the Lookup (a phone contact marked Personal): the undo brings them back. */
  moved_to_lookup?: boolean
  /**
   * The private companies the decision opened to staff: linked to a contact it made business, or named by the contact's
   * email address or website. The undo closes them.
   */
  companies_opened?: string[]
}

export interface MergeRecord {
  id: string
  kind: "person" | "organization"
  kept_id: string
  absorbed_id: string
  by: string
  at: string
  /** What moved across, e.g. emails. */
  moved: Record<string, unknown>
}

/** One row of the inbox view. */
export interface InboxItem {
  activity: Activity
  person?: Person
  organization?: Organization
}

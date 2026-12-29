// The write side of the core model, against a store interface so the rules are tested without Firestore
// (lib/__tests__/core-model.test.ts uses an in-memory store; lib/core-model/firestore-store.ts is the real one).
//
// Rules held here:
//   - duplicates: a Person is matched by email and an Organization by domain; a match is reused, never copied,
//     and a merge is only ever the explicit mergePeople call, which is logged.
//   - consent: set from the source of first touch and only ever moved forward (lib/core-model/consent.ts).
//   - Google Contacts: an arrival from the address book is not stored until someone saves or promotes it; a
//     dismissal writes nothing at all.
//   - promote: the Person's stage moves to lead and the lead is created through the existing lead path, with its
//     consent and suppression checks (build sequence, item 4 first step: "'Create Lead' goes through the
//     existing lead path").
//   - personal contacts (spec, "People: personal and business"): a personal Person is always `private`, the founder
//     only. Only the founder adds, saves or promotes one; promoting makes it `business` at that moment. A personal
//     Person never reaches the lead path, so it never reaches a sequence or broadcast. An arrival that matches a
//     private Person by email is refused for anyone but the founder, without saying whose the address is.
//   - clients never revert: no write moves a stage back from `customer` (lib/core-model/lifecycle.ts).
//   - automation never edits a person's own details (name, emails, phones, title, notes, the Google record): enrichment
//     writes to the Organization only, so only people edit them.
//   - from the phone, the CRM keeps a name, emails, phones, a job title and labels, and nothing else (the founder's rule
//     of 2026-12-28; ./address-book.ts). A Person's `notes` are typed here, never filled from the phone.
//   - the Lookup (TSK-117; lib/core-model/lookup-mark.ts): a record carrying the `archived` mark is out of the CRM.
//     Only setLookupMark writes the mark (NewPerson and NewOrganization leave it out, so no ordinary update, sync
//     merge or edit can set or clear it), and nothing here brings a marked Person back: an arrival that matches one by
//     email is refused until someone restores them. The phone sync alone may match one, to keep its link.
//   - the company rule (TSK-117; lib/core-model/company-rule.ts): a contact from the phone gets its Organization from
//     a business email domain or a card the person supplied, never from the phone's company or notes field.

import type { CohortLike } from "@/lib/prospecting/cohort-match"
import { COLD_LEAD_SOURCES } from "@/lib/prospecting/scorer"
import type {
  Activity,
  ActivityContact,
  AddressBook,
  Affiliation,
  AffiliationRole,
  GoogleLink,
  CoreRole,
  CoreSource,
  LifecycleStage,
  MergeRecord,
  LookupEndedLink,
  LookupMark,
  LookupRestoredBy,
  Organization,
  Person,
  Relationship,
  TriageDecision,
  TriageRecord,
  TriageUndo,
  Visibility,
} from "@/types/core-model"
import { validateActivity, type ActivityInput } from "./activity"
import { businessDetailsOnly, type PersonalDetail } from "./address-book"
import { laterStage } from "./assemble"
import { consentFromSource, mergeConsent } from "./consent"
import { isOwnDomain, normalizeEmail, organizationDomain, organizationNameKey } from "./identity"
import { stageMoveRefusal } from "./lifecycle"
import { scoreOrganization } from "./score"
import { affiliationRoleForDomain, rolesForDomain } from "./own-company"
import { canSee, companyIsPrivate, effectiveVisibility, type VisibilityViewer } from "./visibility"
import { companyFromContact, type CompanyChoice, type SuppliedCard } from "./company-rule"
import { isInLookup, normalizeArchivedMark } from "./lookup-mark"

// `archived` (the Lookup mark) and `restored_by_run` are written only by CoreStore.setLookupMark, never by a create or an
// update.
export type NewPerson = Omit<Person, "id" | "created_at" | "updated_at" | "read_only" | "restored_by_run" | "archived">
export type NewOrganization = Omit<Organization, "id" | "created_at" | "updated_at" | "read_only" | "restored_by_run" | "archived">
export type NewAffiliation = Omit<Affiliation, "id" | "created_at" | "updated_at" | "read_only">

export interface CoreStore {
  getPerson(id: string): Promise<Person | null>
  findPersonByEmail(email: string): Promise<Person | null>
  /** Creates the Person and claims each email; throws DuplicateError if an email is already held. */
  createPerson(input: NewPerson): Promise<Person>
  updatePerson(id: string, patch: Partial<NewPerson>): Promise<Person>
  /** Points each email's claim at `personId` (used by an explicit merge). */
  reassignEmails(emails: string[], personId: string): Promise<void>
  getOrganization(id: string): Promise<Organization | null>
  findOrganizationByDomain(domain: string): Promise<Organization | null>
  /** A stored Organization with no domain whose folded name matches (address-book companies carry no domain). */
  findOrganizationByName(name: string): Promise<Organization | null>
  /** Creates the Organization and claims its domain; throws DuplicateError if the domain is held. */
  createOrganization(input: NewOrganization): Promise<Organization>
  updateOrganization(id: string, patch: Partial<NewOrganization>): Promise<Organization>
  findAffiliation(personId: string, organizationId: string, role: AffiliationRole): Promise<Affiliation | null>
  /** The Person's current links, read fresh (no cache): what a move to the Lookup ends. */
  activeAffiliationsOf(personId: string): Promise<Affiliation[]>
  createAffiliation(input: NewAffiliation): Promise<Affiliation>
  /** Role, title or `active`. Links are never deleted; a move marks the old one inactive. */
  updateAffiliation(id: string, patch: Partial<Pick<Affiliation, "role" | "title" | "active">>): Promise<void>
  /** Write-once. There is no update or delete. */
  createActivity(input: ActivityInput): Promise<Activity>
  /** Write-once under a chosen id: false, writing nothing, when that id is already recorded. */
  createActivityOnce(id: string, input: ActivityInput): Promise<boolean>
  getTriage(activityId: string): Promise<TriageRecord | null>
  recordTriage(record: TriageRecord): Promise<void>
  /** Undo only (undoTriage): the activity goes back to the inbox. */
  removeTriage(activityId: string): Promise<void>
  recordMerge(record: Omit<MergeRecord, "id">): Promise<void>
  /**
   * One transaction (M15): reads both People, lets `plan` decide on those reads (it throws CoreRuleError to refuse),
   * then writes the kept Person's patch, the absorbed Person's `merged_into`, the moved email claims and the merge
   * record together. A patch key whose value is undefined clears the field. Returns the kept Person as written.
   */
  mergePeopleAtomically(keepId: string, absorbId: string, plan: (keep: Person | null, absorb: Person | null) => PersonMergePlan): Promise<Person>
  /**
   * The only write that changes a stored Activity (the founder's rule of 2026-12-28; ./contact-trim.ts): one transaction
   * that reads the Person, merged-away ones included, and every Activity recorded on them, lets `plan` decide on those
   * reads (it throws CoreRuleError to refuse, or returns null for nothing to do), then writes the Person's patch, the
   * entries' redactions and one triaged history entry together. Returns the plan as written.
   */
  trimPersonAtomically(id: string, plan: (person: Person | null, activities: Activity[]) => PersonTrimPlan | null): Promise<PersonTrimPlan | null>
  /**
   * The only writer of the Lookup mark (TSK-117). One transaction, on its own read: a mark is set only on a record that
   * has none, and cleared only from one that has one; a missing or merged record is refused. Refusals are
   * CoreRuleError: 404 `not_found`, 409 `merged`, `already_in_lookup`, `not_in_lookup` or `changed`.
   */
  setLookupMark(kind: "person" | "organization", id: string, mark: LookupMark | null, opts?: LookupMarkOptions): Promise<void>
}

export interface LookupMarkOptions {
  /** Clearing only: the add run bringing the record back. The mark it clears is kept on the record (`restored_by_run`). */
  restoredByRun?: string
  /** Refuse (`changed`) unless the record's `updated_at` is still this: nobody has edited it since. */
  unchangedSince?: string
}

/**
 * The check setLookupMark makes on its transaction's read (shared by the Firestore and in-memory stores). Throws
 * CoreRuleError to refuse.
 */
export function lookupMarkRefusal(current: { archived?: unknown; merged_into?: string; updated_at?: string } | null, mark: LookupMark | null, opts: LookupMarkOptions = {}): void {
  if (!current) throw new CoreRuleError("Not found", 404, "not_found")
  if (current.merged_into) throw new CoreRuleError("That record was merged into another; move the one it was merged into.", 409, "merged")
  const marked = isInLookup(current)
  if (mark && marked) throw new CoreRuleError("That record is already in the Lookup.", 409, "already_in_lookup")
  if (!mark && !marked) throw new CoreRuleError("That record is not in the Lookup.", 409, "not_in_lookup")
  if (opts.unchangedSince && current.updated_at !== opts.unchangedSince) throw new CoreRuleError("That record was changed since.", 409, "changed")
}

/** The stamp a clearing write leaves for an add run (shared by the two stores); empty for every other write. */
export function restoredByPatch(current: { archived?: LookupMark } | null, mark: LookupMark | null, opts: LookupMarkOptions | undefined, at: string): { restored_by_run?: LookupRestoredBy } {
  return !mark && opts?.restoredByRun && current?.archived ? { restored_by_run: { run_id: opts.restoredByRun, at, mark: current.archived } } : {}
}

/** What a contact trim writes, decided by planContactTrim (./contact-trim.ts) on the transaction's own reads. */
export interface PersonTrimPlan {
  /** A key whose value is undefined clears the field. */
  patch: Partial<NewPerson>
  /** The history entries that held a personal detail, with it taken out. Only what an entry held is ever rewritten. */
  activities: { id: string; patch: ActivityRedaction }[]
  /** The names of what came out: never a value. */
  removed: PersonalDetail[]
  /** The history entry saying so. */
  entry: ActivityInput
}

/** The parts of a stored Activity a trim may rewrite. `body: null` clears it. */
export type ActivityRedaction = Partial<Pick<Activity, "change" | "contact">> & { body?: null }

/** What a merge writes, decided by planPersonMerge on the transaction's own reads. */
export interface PersonMergePlan {
  keepPatch: Partial<NewPerson>
  /** The absorbed Person's emails the kept one did not have: their claims move to the kept Person. */
  moved: string[]
  record: Omit<MergeRecord, "id">
}

/** The existing lead path (lib/firestore-leads.ts), behind an interface so it can be tested. */
export interface LeadPath {
  /** Never called for a personal Person: the service refuses before it gets here. */
  createLeadFor(person: Person, activity: Activity): Promise<{ leadId: string | null; created?: boolean }>
  /** Undo only: removes a lead this triage created a moment ago. A lead that already existed is never touched. */
  removeLead?(leadId: string): Promise<void>
}

export class DuplicateError extends Error {
  constructor(
    message: string,
    readonly existingId: string,
    /** Which kind of record holds it. */
    readonly kind: "person" | "organization",
  ) {
    super(message)
    this.name = "DuplicateError"
  }
}

/** Said when the record holding an email or a website is one this viewer may not see. Neither says whose it is. */
export const EMAIL_NOT_USABLE = "That email address is already on file"
export const WEBSITE_NOT_USABLE = "That website cannot be saved here. Ask the founder to add it."

/**
 * What someone is told when an email or a website is already held: which record has it, only when they may see that
 * record (TSK-176). Fails closed: a record that is missing, or no viewer, gets the plain refusal with no id.
 */
export async function duplicateAnswer(
  store: Pick<CoreStore, "getPerson" | "getOrganization">,
  err: DuplicateError,
  viewer: VisibilityViewer | null,
): Promise<{ error: string; existing_id?: string }> {
  const holder = viewer && (err.kind === "person" ? await store.getPerson(err.existingId) : await store.getOrganization(err.existingId))
  if (viewer && holder && canSee(holder, viewer)) return { error: err.message, existing_id: err.existingId }
  return { error: err.kind === "person" ? EMAIL_NOT_USABLE : WEBSITE_NOT_USABLE }
}

export class CoreRuleError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 502 = 400,
    /** A machine-readable reason, e.g. `jurisdiction_locked`, `client_never_reverts`. */
    readonly code?: string,
  ) {
    super(message)
    this.name = "CoreRuleError"
  }
}

const now = () => new Date().toISOString()

// ── Person ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface PersonArrival {
  contact: ActivityContact
  source: CoreSource
  at: string
  actor?: string
  stage?: LifecycleStage
  roles?: CoreRole[]
  visibility?: Visibility
  /** Defaults to `business`. `personal` makes the Person `private`. */
  relationship?: Relationship
  /** True only when the founder is acting: an arrival may then match (and update) a private Person. */
  allowPrivate?: boolean
  /** The Google contact, for a Person created from the address book. Kept under the rule (`businessDetailsOnly`). */
  address_book?: AddressBook
  /** The Google link, written with a new Person in the same write (the sync's import). */
  google?: GoogleLink
  /** The Cleanup add run making them (TSK-117), written with a new Person in the same write. */
  saved_by_run?: string
  /**
   * The phone sync only: an address-book contact may match a Person in the Lookup by email, to keep its link (the mark
   * stays). Everything else that matches one is refused (`in_lookup`) until someone restores them.
   */
  allowLookup?: boolean
}

/** The message every refused arrival for a Lookup record carries. Says nothing a viewer could not already see. */
export const IN_LOOKUP_MESSAGE = "That person is in the Lookup. Restore them first, or dismiss this."

/** The relationship and visibility a new record gets. Personal is always `private`. */
export function relationshipAndVisibility(input: { relationship?: Relationship; visibility?: Visibility }): {
  relationship: Relationship
  visibility: Visibility
} {
  const relationship: Relationship = input.relationship === "personal" ? "personal" : "business"
  if (relationship === "personal") return { relationship, visibility: "private" }
  // A business record may be restricted, never private: private is the founder's personal tier.
  return { relationship, visibility: input.visibility === "restricted" ? "restricted" : "business" }
}

/** Refuses, for anyone but the founder, an arrival that matched a private Person. Says nothing about whose it is. */
function assertMayTouch(person: Person, allowPrivate: boolean | undefined) {
  if (effectiveVisibility(person) === "private" && !allowPrivate) {
    throw new CoreRuleError("That email address is already on file.", 409)
  }
}

/** Match the Person by email, or create one. A known Person's stage only moves forward and consent only gains. */
export async function ensurePerson(store: CoreStore, input: PersonArrival): Promise<{ person: Person; created: boolean }> {
  const email = normalizeEmail(input.contact.email)
  const stage = input.stage ?? "contact"
  if (email) {
    const existing = await store.findPersonByEmail(email)
    if (existing) {
      assertMayTouch(existing, input.allowPrivate)
      if (isInLookup(existing) && !input.allowLookup) throw new CoreRuleError(IN_LOOKUP_MESSAGE, 409, "in_lookup")
      const consent = mergeConsent(existing.consent, consentFromSource(input.source, input.at))
      const nextStage = laterStage(existing.lifecycle_stage, stage)
      const roles = Array.from(new Set([...existing.roles, ...(input.roles ?? [])]))
      const changed =
        nextStage !== existing.lifecycle_stage ||
        consent !== existing.consent ||
        roles.length !== existing.roles.length
      const person = changed
        ? await store.updatePerson(existing.id, { lifecycle_stage: nextStage, consent, roles })
        : existing
      return { person, created: false }
    }
  }
  const name = (input.contact.name ?? "").trim() || email || (input.contact.phone ?? "").trim()
  if (!name) throw new CoreRuleError("A person needs a name or an email.")
  const rv = relationshipAndVisibility(input)
  if (rv.relationship === "personal" && !input.allowPrivate) {
    throw new CoreRuleError("Only the founder can add a personal contact.", 400)
  }
  if (rv.relationship === "personal" && stage !== "contact") {
    throw new CoreRuleError("A lead or client is a business contact; add them as business.", 400)
  }
  const book = input.address_book && businessDetailsOnly(input.address_book)
  const person = await store.createPerson({
    name,
    emails: book ? Array.from(new Set(book.emails.map((e) => normalizeEmail(e.value)).filter(Boolean))) : email ? [email] : [],
    phones: book ? book.phones.map((p) => p.value).filter(Boolean) : input.contact.phone ? [input.contact.phone] : [],
    title: input.contact.title || undefined,
    lifecycle_stage: stage,
    roles: input.roles ?? [],
    consent: consentFromSource(input.source, input.at),
    source: input.source,
    country: input.contact.country || undefined,
    location: input.contact.location || undefined,
    ...rv,
    address_book: book,
    google: input.google,
    added_by: input.actor,
    legacy_refs: [],
    saved_by_run: input.saved_by_run,
  })
  return { person, created: true }
}

// ── Organization ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Match the Organization by domain, or create and score it (scoring on arrival). An arrival with no company
 * domain (a free-mail address and no website) makes no Organization, because nothing could match it again. One that
 * matches an Organization in the Lookup gets none either. One that matches a private company opens it to staff only when
 * the caller says it may (`mayOpen`); left out, the company is returned still private.
 */
export async function ensureOrganization(
  store: CoreStore,
  input: {
    name?: string
    website?: string
    email?: string
    location?: string
    roles?: CoreRole[]
    /** `private` when the company comes only from a personal contact. */
    visibility?: Visibility
    /** Address-book companies carry a name and often no domain: match or create by name. */
    byName?: boolean
    /** True when this may open a private company: a business arrival, or the founder's own add. Never a staff member's add. */
    mayOpen?: boolean
    /** Told the id of a private company this opened, so a decision that is undone can close it again. */
    onOpened?: (organizationId: string) => void
    /** The Cleanup add run making it (TSK-117), written with a new Organization in the same write. */
    saved_by_run?: string
  },
  cohorts: CohortLike[],
): Promise<Organization | null> {
  const domain = organizationDomain({ website: input.website, email: input.email })
  const visibility: Visibility = input.visibility === "private" ? "private" : "business"
  const name = (input.name ?? "").trim()
  if (!domain && !(input.byName && organizationNameKey(name))) return null
  const existing = domain ? await store.findOrganizationByDomain(domain) : await store.findOrganizationByName(name)
  // A company in the Lookup keeps its domain claim, and nothing brings it back but a person's restore: the arrival is
  // left without a company rather than linked to a record no CRM view shows.
  if (existing && isInLookup(existing)) return null
  if (existing) {
    // A company first seen only through a personal contact becomes business once a business arrival names it.
    if (existing.visibility === "private" && visibility !== "private" && input.mayOpen === true) {
      const opened = await store.updateOrganization(existing.id, { visibility: "business" })
      input.onOpened?.(opened.id)
      return opened
    }
    return existing
  }
  const at = now()
  const base = { name: name || domain, location: input.location || undefined }
  try {
    return await store.createOrganization({
      ...base,
      domain: domain || undefined,
      // 434's own company never takes the prospect or client role, and is never scored.
      roles: rolesForDomain(domain, input.roles ?? []),
      visibility,
      legacy_refs: [],
      saved_by_run: input.saved_by_run,
      ...(isOwnDomain(domain) ? {} : scoreOrganization(base, cohorts, at)),
    })
  } catch (err) {
    // Another arrival claimed the domain first: use theirs.
    if (err instanceof DuplicateError) {
      const winner = await store.getOrganization(err.existingId)
      if (winner) return winner
    }
    throw err
  }
}

export async function ensureAffiliation(store: CoreStore, personId: string, organizationId: string, role: AffiliationRole, title?: string, savedByRun?: string) {
  const existing = await store.findAffiliation(personId, organizationId, role)
  if (existing) return existing
  return store.createAffiliation({ person_id: personId, organization_id: organizationId, role, title, active: true, ...(savedByRun ? { saved_by_run: savedByRun } : {}) })
}

// ── Edits, logged, and private companies opened ──────────────────────────────────────────────────────────────

/** Who made a change, as its history entry says it. */
export interface EditedBy {
  actor: string
  /** The assistant that carried out a person's request (TSK-116's connector edit), named on every history entry. */
  assistant?: string
  now?: () => string
}

export type Change = { field: string; before: unknown; after: unknown; winner: "crm" }

/** Write an edit to a record's history, each field before and after, with the visibility the record has. */
export async function logEdit(store: CoreStore, by: EditedBy, target: { person?: Person; organization?: Organization }, changes: Change[], summary: string) {
  if (changes.length === 0) return
  const at = (by.now ?? now)()
  const record = target.person ?? target.organization
  const activity = await store.createActivity({
    type: "record_edit",
    source: "manual",
    occurred_at: at,
    contact: target.person ? { name: target.person.name, email: target.person.emails[0] } : { company: target.organization?.name },
    person_id: target.person?.id,
    organization_id: target.organization?.id,
    summary: by.assistant ? `${summary} (by an assistant: ${by.assistant})` : summary,
    // Firestore refuses `undefined`; a missing value is kept as null.
    change: changes.map((c) => ({ ...c, before: c.before ?? null, after: c.after ?? null })),
    visibility: record ? effectiveVisibility(record) : "business",
    created_by: by.actor,
  })
  // An edit is not an arrival: triaged at once, so it never reaches the inbox.
  await store.recordTriage({ id: activity.id, decision: "save", by: by.actor, at, person_id: target.person?.id })
}

/** Whether every staff member sees this Person: the only kind of contact that opens a private company. */
const staffSee = (person: Person) => effectiveVisibility(person) === "business"

/**
 * A company's visibility follows its people. One known only through a personal contact is private; once the founder links
 * a business contact to it, or makes a contact already linked to it business, staff see it (TSK-167), as they do when a
 * business arrival names it (`ensureOrganization`). Its personal contacts stay his alone (./view-filter.ts). The People
 * page (./edit.ts) and the inbox (`triageActivity`) both open companies here.
 *
 * Fails closed: only the founder's own decision opens a company, because only he can see that it is there, and only a
 * contact every staff member sees opens it; a restricted one does not. The stored records decide, because the view may be
 * up to 30 seconds old. Its log entry names no one: a contact made personal or restricted later must not stay named on a
 * company staff can read. The Person's own entry says what was linked. The error names no company either, because an
 * assistant acting for him may be the one that reads it.
 */
export async function openPrivateCompanies(store: CoreStore, personId: string, companyIds: string[], by: EditedBy & { founder: boolean }): Promise<void> {
  if (!by.founder || companyIds.length === 0) return
  const person = await store.getPerson(personId)
  if (!person || person.merged_into || isInLookup(person) || !staffSee(person)) return
  for (const id of new Set(companyIds)) {
    const org = await store.getOrganization(id)
    if (!org || org.visibility !== "private" || isInLookup(org)) continue
    let opened: Organization
    try {
      opened = await store.updateOrganization(org.id, { visibility: "business" })
    } catch (err) {
      console.error("[core edit] a private company did not open:", err instanceof Error ? err.message : err)
      throw new CoreRuleError("The contact was saved, but a private company linked to them is still visible only to you. Remove that link and add it again.", 502)
    }
    await logEdit(store, by, { organization: opened }, [{ field: "visibility", before: "private", after: "business", winner: "crm" }], "Visible to staff: a business contact was linked")
  }
}

/** The private companies a Person is linked to now, by the stored records. */
async function privateCompaniesOf(store: CoreStore, personId: string): Promise<string[]> {
  const ids = new Set((await store.activeAffiliationsOf(personId)).map((a) => a.organization_id))
  const found = await Promise.all([...ids].map((id) => store.getOrganization(id)))
  return found.flatMap((o) => (o && o.visibility === "private" && !isInLookup(o) ? [o.id] : []))
}

/**
 * Record an Activity that is history, not an arrival, exactly once however often it is tried (a Cleanup batch that stopped
 * and runs again). The triage record goes first, so the Activity is never in the inbox, not even for a moment.
 */
export async function recordOnce(store: CoreStore, id: string, input: ActivityInput, by: string): Promise<void> {
  if (!(await store.getTriage(id))) await store.recordTriage({ id, decision: "save", by, at: input.occurred_at, person_id: input.person_id })
  await store.createActivityOnce(id, input)
}

// ── Arrivals and activities ──────────────────────────────────────────────────────────────────────────────────

/**
 * Record a touch against its Person (created or matched by email) and Organization (by domain). The activity is
 * validated first, so an email without its full text is refused before anything is written.
 */
export async function recordArrival(
  store: CoreStore,
  input: Omit<ActivityInput, "person_id" | "organization_id" | "visibility" | "relationship"> & {
    stage?: LifecycleStage
    roles?: CoreRole[]
    visibility?: Visibility
    relationship?: Relationship
    allowPrivate?: boolean
    address_book?: AddressBook
    google?: GoogleLink
    allowLookup?: boolean
    /**
     * True when the contact may open a private company they belong to: a business arrival, or the founder's own add. Left
     * out for a staff member typing someone in, who cannot see that the company is there: it stays private, and what they
     * wrote does not point at it (TSK-168).
     */
    opensCompany?: boolean
    /** Told the id of a private company this opened (`ensureOrganization`). */
    onOpened?: (organizationId: string) => void
    /** A card the person supplied (email signature, contact card): step 2 of the company rule for a phone contact. */
    card?: SuppliedCard
  },
  cohorts: CohortLike[],
): Promise<{ person: Person; organization: Organization | null; activity: Activity; created: boolean; company?: CompanyChoice }> {
  const { stage, roles, visibility, relationship, allowPrivate, address_book, google, allowLookup, opensCompany, onOpened, card, ...activityInput } = input
  const problem = validateActivity({ ...activityInput })
  if (problem) throw new CoreRuleError(problem)
  const { person, created } = await ensurePerson(store, {
    contact: input.contact,
    source: input.source,
    at: input.occurred_at,
    actor: input.created_by,
    stage,
    roles,
    visibility,
    relationship,
    allowPrivate,
    address_book,
    google,
    allowLookup,
  })
  const fromAddressBook = Boolean(address_book) || input.source === "google_contacts"
  const mayOpen = opensCompany === true && staffSee(person)
  let organization: Organization | null
  let company: CompanyChoice | undefined
  if (fromAddressBook) {
    // The company rule: a business email domain, else a card the person supplied, else nothing (the founder is asked
    // when he marks the contact business). Never the phone's company or notes field (contact.company here). A personal
    // contact gets no Organization at all.
    company =
      person.relationship === "personal"
        ? undefined
        : companyFromContact({ emails: [...(address_book?.emails ?? []).map((e) => e.value), input.contact.email], card })
    organization =
      company?.from === "email_domain"
        ? await ensureOrganization(store, { website: company.domain, location: input.contact.location, mayOpen, onOpened }, cohorts)
        : company?.from === "supplied_card"
          ? await ensureOrganization(
              store,
              { name: company.name, website: company.domain, location: input.contact.location, byName: !company.domain, mayOpen, onOpened },
              cohorts,
            )
          : null
  } else {
    organization = await ensureOrganization(
      store,
      {
        name: input.contact.company,
        website: input.contact.website,
        // A personal address names a person, not a company: only a business email's domain makes an Organization.
        email: person.relationship === "personal" ? undefined : input.contact.email,
        location: input.contact.location,
        visibility: person.relationship === "personal" ? "private" : "business",
        mayOpen,
        onOpened,
      },
      cohorts,
    )
  }
  const role: AffiliationRole = roles?.[0] ?? (fromAddressBook ? "works_at" : "prospect")
  if (organization) {
    await ensureAffiliation(store, person.id, organization.id, affiliationRoleForDomain(organization.domain, role), input.contact.title)
  }
  const visible = effectiveVisibility(person)
  const activity = await store.createActivity({
    ...activityInput,
    // The activity carries its Person's visibility, so it stays hidden even if read without its Person.
    visibility: visible,
    person_id: person.id,
    // One others may read never points at a company that is still private: the view would hide it from whoever wrote it,
    // and the reply would hand them the company's id. The link above keeps where the Person works, for the founder.
    organization_id: organization && (visible === "private" || !companyIsPrivate(organization)) ? organization.id : undefined,
  })
  return { person, organization, activity, created, ...(company ? { company } : {}) }
}

// ── Triage ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface TriageResult {
  decision: TriageDecision
  /** False only for a dismissed Google Contacts entry: nothing about it was written. */
  stored: boolean
  person?: Person
  leadId?: string
  /** The activity the decision was recorded on (a phone arrival gets a new one when saved): what an undo names. */
  activityId?: string
  /** True when the decision put the Person in the Lookup (Personal on a phone arrival). */
  inLookup?: boolean
  /** Which company a phone contact kept as business got, by the company rule; `ask_founder` when nothing qualified. */
  company?: CompanyChoice
}

/** True for a contact from the founder's phone, still waiting or already stored (after an undo). */
export function isPhoneContact(activity: Pick<Activity, "source" | "type">): boolean {
  return activity.source === "google_contacts" && activity.type === "google_contact"
}

/** True for an address-book entry that is waiting in the inbox and has never been written to the store. */
export function isPendingGoogleContact(activity: Pick<Activity, "source" | "type" | "read_only">): boolean {
  return activity.source === "google_contacts" && Boolean(activity.read_only)
}

/**
 * The waiting address-book arrivals (lib/google-contacts/server.ts holds them until someone decides). `discard`
 * forgets one: after a dismissal nothing about it is left in the CRM. `link` ties a saved Person to its Google contact.
 */
export interface PendingArrivals {
  discard(activityId: string): Promise<void>
  link(person: Person, activity: Activity): Promise<Person>
}

export const NO_PENDING_ARRIVALS: PendingArrivals = {
  async discard() {},
  async link(person) {
    return person
  },
}

/**
 * Promote (to lead), save (as a contact) or dismiss an inbox item. A Google Contacts entry that is dismissed is
 * never stored: this returns before any write to the store. Every other decision is recorded once, keyed on the
 * activity id.
 *
 * Personal contacts: `founder` must be true to save one as personal, to act on anything linked to a private Person,
 * or to promote one. Promotion makes the Person `business` at that moment, before the lead path is reached, so a
 * personal Person never becomes a lead.
 *
 * A contact from the phone (TSK-117): **Personal** keeps the new Person in the Lookup, out of the CRM and private to the
 * founder; someone the CRM already had stays where they are. **Business** (or a lead) makes the Person business, and
 * `company` says whether the company rule found a company or the founder is to be asked.
 *
 * Making a personal contact business here opens the private companies he had linked them to, as the People page does
 * (`openPrivateCompanies`; TSK-168). It is the last step, after the decision is recorded: if it fails he is told, and the
 * decision stands.
 */
export async function triageActivity(
  store: CoreStore,
  leads: LeadPath,
  input: { activity: Activity; decision: TriageDecision; actor: string; founder?: boolean; relationship?: Relationship },
  cohorts: CohortLike[],
  pending: PendingArrivals = NO_PENDING_ARRIVALS,
): Promise<TriageResult> {
  const { decision, actor } = input
  const founder = input.founder === true
  let activity = input.activity
  if (activity.triaged) throw new CoreRuleError("This item has already been triaged.", 409)
  if (decision === "promote" && !normalizeEmail(activity.contact.email)) {
    throw new CoreRuleError("A lead needs an email address; save this person as a contact instead.")
  }
  if (effectiveVisibility(activity) === "private" && !founder) throw new CoreRuleError("Not found", 404)
  // A phone contact back in the inbox after an undo: the Person that arrival made is already stored, so this decision is
  // about that Person. Without it, one with no email would be copied, and a dismissed one would stay in the CRM.
  const phone = isPhoneContact(activity)
  const made = phone && !isPendingGoogleContact(activity) ? await personMadeByArrival(store, activity) : null
  if (made && !founder && effectiveVisibility(made) === "private") throw new CoreRuleError("Not found", 404)
  // A lead is always business. Otherwise the decision's relationship, or the one the arrival came with.
  const relationship: Relationship =
    decision === "promote" ? "business" : (input.relationship ?? activity.relationship ?? made?.relationship ?? "business")
  if (relationship === "personal" && !founder) throw new CoreRuleError("Only the founder can save a personal contact.", 400)
  const arrivalRelationship: Relationship = activity.relationship ?? "business"
  // The Person as it was before this decision, so an undo can put it back (undoTriage).
  const email = normalizeEmail(activity.contact.email)
  const prior = made ?? (email ? await store.findPersonByEmail(email) : null)
  const before: TriageUndo["person_before"] = prior
    ? { lifecycle_stage: prior.lifecycle_stage, relationship: prior.relationship, visibility: prior.visibility }
    : undefined
  const undoOf = (person: Person | undefined, leadCreated: boolean, movedToLookup = false): TriageUndo => ({
    person_created: Boolean(person && !prior),
    ...(before ? { person_before: before } : {}),
    lead_created: leadCreated,
    arrival_relationship: arrivalRelationship,
    ...(movedToLookup ? { moved_to_lookup: true } : {}),
    ...(opened.size || toOpen.length ? { companies_opened: [...new Set([...opened, ...toOpen])] } : {}),
  })
  // The private companies this decision has opened by the contact's email address or website, which an undo closes again.
  const opened = new Set<string>()
  const onOpened = (organizationId: string) => void opened.add(organizationId)
  let company: CompanyChoice | undefined
  // The private companies someone held as personal is already linked to, read before a company is added for them.
  let toOpen: string[] = []
  const makeBusiness = async (person: Person): Promise<Person> => {
    if (person.relationship !== "personal") return person
    const linked = await privateCompaniesOf(store, person.id)
    const business = await promoteToBusiness(store, person, founder)
    toOpen = linked
    return business
  }

  if (isPendingGoogleContact(activity)) {
    if (decision === "dismiss") {
      await pending.discard(activity.id)
      return { decision, stored: false }
    }
    if (activity.relationship === "personal" && !founder) throw new CoreRuleError("Not found", 404)
    // Saved or promoted: only now is the entry written, as a Person and its Activity.
    const { read_only: _r, triaged: _t, id: pendingId, created_at: _c, visibility: _v, relationship: _rel, address_book: _b, ...rest } = activity
    const book = activity.address_book
    const arrival = await recordArrival(
      store,
      {
        ...rest,
        type: "google_contact",
        legacy_ref: undefined,
        created_by: actor,
        stage: decision === "promote" ? "lead" : "contact",
        relationship,
        allowPrivate: founder,
        opensCompany: true,
        onOpened,
        address_book: book,
      },
      cohorts,
    )
    let linked = await pending.link(arrival.person, activity)
    company = arrival.company
    if (relationship === "business" && linked.relationship === "personal") {
      // The address matched someone he held as personal: his Business (or Lead) is the promotion, company and all.
      linked = await makeBusiness(linked)
      company = await companyForPhoneContact(store, linked, activity.contact, cohorts, onOpened)
    }
    const toLookup = relationship === "personal" && arrival.created
    if (toLookup) linked = await keepInLookup(store, linked, actor, "personal")
    await pending.discard(pendingId)
    activity = { ...arrival.activity }
    if (decision === "save") {
      await store.recordTriage({ id: activity.id, decision, by: actor, at: now(), person_id: linked.id, undo: undoOf(linked, false, toLookup) })
      await openPrivateCompanies(store, linked.id, toOpen, { founder, actor })
      return { decision, stored: true, person: linked, activityId: activity.id, inLookup: toLookup, ...(company ? { company } : {}) }
    }
  } else {
    const existing = await store.getTriage(activity.id)
    if (existing) throw new CoreRuleError("This item has already been triaged.", 409)
  }

  if (made && (decision === "dismiss" || (decision === "save" && relationship === "personal"))) {
    const person = await keepInLookup(store, made, actor, decision === "dismiss" ? "marked" : "personal")
    await store.recordTriage({ id: activity.id, decision, by: actor, at: now(), person_id: person.id, undo: undoOf(person, false, true) })
    return { decision, stored: true, person, activityId: activity.id, inLookup: true }
  }

  if (decision === "dismiss") {
    await store.recordTriage({ id: activity.id, decision, by: actor, at: now(), undo: undoOf(undefined, false) })
    return { decision, stored: true, activityId: activity.id }
  }

  let person: Person
  let toLookup = false
  if (made) {
    person = await makeBusiness(made)
    if (decision === "promote" && person.lifecycle_stage === "contact") person = await store.updatePerson(person.id, { lifecycle_stage: "lead" })
    company = await companyForPhoneContact(store, person, activity.contact, cohorts, onOpened)
  } else {
    const ensured = await ensurePerson(store, {
      contact: activity.contact,
      source: activity.source,
      at: activity.occurred_at || now(),
      actor,
      stage: decision === "promote" ? "lead" : "contact",
      relationship,
      allowPrivate: founder,
    })
    person = ensured.person
    toLookup = phone && relationship === "personal" && ensured.created
    if (toLookup) person = await keepInLookup(store, person, actor, "personal")
    if (phone && relationship === "business" && person.relationship === "personal") {
      person = await makeBusiness(person)
      company = await companyForPhoneContact(store, person, activity.contact, cohorts, onOpened)
    } else if (phone && founder && relationship === "business" && activity.organization_id) {
      // Someone the CRM already had as business, decided again after an undo: the undo closed the company this arrival had
      // opened, so this decision opens that one again.
      const org = await store.getOrganization(activity.organization_id)
      if (org?.visibility === "private" && !isInLookup(org)) toOpen = [org.id]
    }
  }
  // A stored activity already links its Organization; one read from an old collection gets it matched or
  // created now, so the saved Person has its company.
  if (activity.read_only) {
    const org = await ensureOrganization(
      store,
      { name: activity.contact.company, website: activity.contact.website, email: activity.contact.email, mayOpen: staffSee(person), onOpened },
      cohorts,
    )
    if (org) await ensureAffiliation(store, person.id, org.id, affiliationRoleForDomain(org.domain, "prospect"), activity.contact.title)
  }

  let leadId: string | undefined
  let leadCreated = false
  if (decision === "promote") {
    person = await makeBusiness(person)
    const result = await leads.createLeadFor(person, activity)
    if (!result.leadId) throw new CoreRuleError("The lead could not be created through the lead path.", 502)
    leadId = result.leadId
    leadCreated = result.created === true
  }
  await store.recordTriage({
    id: activity.id,
    decision,
    by: actor,
    at: now(),
    person_id: person.id,
    ...(leadId ? { lead_id: leadId } : {}),
    undo: undoOf(person, leadCreated, toLookup),
  })
  await openPrivateCompanies(store, person.id, toOpen, { founder, actor })
  return { decision, stored: true, person, leadId, activityId: activity.id, inLookup: toLookup, ...(company ? { company } : {}) }
}

/**
 * Put a phone contact he just decided on in the Lookup: `personal` for Personal, `marked` for a dismissal after an undo.
 * The decision is already recorded on the arrival's own Activity, so no second history entry is written. Their current
 * links end with it, listed in the mark as moveToLookup does (./lookup-move.ts), so an undo or a restore reopens exactly
 * those: Business, then Undo, then Personal must not leave a company linked to someone in the Lookup.
 */
async function keepInLookup(store: CoreStore, person: Person, actor: string, reason: "personal" | "marked"): Promise<Person> {
  if (reason === "personal" && person.relationship !== "personal") {
    await store.updatePerson(person.id, relationshipAndVisibility({ relationship: "personal" }))
  }
  const ended: LookupEndedLink[] = (await store.activeAffiliationsOf(person.id)).map((link) => ({
    id: link.id,
    person_id: link.person_id,
    organization_id: link.organization_id,
    role: link.role,
    ...(link.title ? { title: link.title } : {}),
  }))
  // The mark first, then the links, as moveToLookup: a stop in between leaves the mark naming a link that is still open.
  await store.setLookupMark("person", person.id, { at: now(), by: actor, reason, via: "admin", before: { ended_links: ended } })
  for (const link of ended) await store.updateAffiliation(link.id, { active: false })
  return (await store.getPerson(person.id)) ?? person
}

/** How close together recordArrival writes a new Person and its Activity. */
const MADE_TOGETHER_MS = 60_000

/**
 * The Person a stored phone arrival made, or null when it matched someone the CRM already had (their record is older
 * than the arrival's Activity), or when someone has done something with them since: merged, moved, or made a lead.
 */
async function personMadeByArrival(store: CoreStore, activity: Activity): Promise<Person | null> {
  const person = activity.person_id ? await store.getPerson(activity.person_id) : null
  if (!person || person.merged_into || isInLookup(person) || person.source !== "google_contacts" || person.lifecycle_stage !== "contact") return null
  const apart = Date.parse(activity.created_at) - Date.parse(person.created_at)
  return Math.abs(apart) <= MADE_TOGETHER_MS ? person : null
}

/** The company rule for a phone contact made business after it was stored: its work email's company, linked; else ask. */
async function companyForPhoneContact(
  store: CoreStore,
  person: Person,
  contact: ActivityContact,
  cohorts: CohortLike[],
  onOpened: (organizationId: string) => void,
): Promise<CompanyChoice> {
  const company = companyFromContact({ emails: [...person.emails, contact.email] })
  if (company.from !== "email_domain") return company
  const organization = await ensureOrganization(store, { website: company.domain, location: contact.location, mayOpen: staffSee(person), onOpened }, cohorts)
  if (organization) await ensureAffiliation(store, person.id, organization.id, affiliationRoleForDomain(organization.domain, "works_at"), contact.title)
  return company
}

/** How long a triage decision can be undone. The toast offers Undo for a few seconds; the server allows a little more. */
export const TRIAGE_UNDO_WINDOW_MS = 2 * 60 * 1000

/**
 * Undo a triage decision made a moment ago (the founder, 2026-11-16, after a Lead tapped by accident): the activity goes
 * back to the inbox, the Person's stage and relationship go back to what they were (a Person this triage created goes
 * back to an unsorted contact, as the arrival proposed it), and a lead this triage created through the lead path is
 * removed. A lead that already existed is left alone. A private company the decision opened, through a link or by the
 * contact's email address or website, is private again. Only the person who decided, or the founder, may undo, and only
 * within TRIAGE_UNDO_WINDOW_MS. A record written before undo existed is never undone.
 */
export async function undoTriage(
  store: CoreStore,
  leads: LeadPath,
  input: { activityId: string; actor: string; founder?: boolean; at?: string },
): Promise<{ decision: TriageDecision; leadRemoved: boolean }> {
  const rec = await store.getTriage(input.activityId)
  if (!rec) throw new CoreRuleError("There is nothing to undo.", 404)
  if (rec.by !== input.actor && input.founder !== true) throw new CoreRuleError("Only the person who decided can undo it.", 403)
  const at = Date.parse(input.at ?? now())
  if (!(at - Date.parse(rec.at) <= TRIAGE_UNDO_WINDOW_MS)) throw new CoreRuleError("Too late to undo. Change it on the person instead.", 409)
  if (!rec.undo) throw new CoreRuleError("This decision was recorded before undo existed; change it on the person instead.", 409)
  let leadRemoved = false
  if (rec.lead_id && rec.undo.lead_created) {
    if (!leads.removeLead) throw new CoreRuleError("The lead path cannot remove a lead.", 502)
    await leads.removeLead(rec.lead_id)
    leadRemoved = true
  }
  // Closed first, while the decision is still there to undo again if this stops partway.
  for (const id of rec.undo.companies_opened ?? []) {
    const org = await store.getOrganization(id)
    if (!org || org.visibility !== "business" || isInLookup(org)) continue
    const closed = await store.updateOrganization(org.id, { visibility: "private" })
    await logEdit(store, { actor: input.actor }, { organization: closed }, [{ field: "visibility", before: "business", after: "private", winner: "crm" }], "Private again: the decision that opened it was undone")
  }
  if (rec.person_id) {
    // The Lookup first: the arrival goes back to the inbox to be decided again, so its Person comes back with it.
    // The links it ended reopen before the mark clears, as restoreFromLookup.
    const mark = rec.undo.moved_to_lookup ? normalizeArchivedMark((await store.getPerson(rec.person_id))?.archived) : undefined
    if (mark) {
      for (const link of mark.before.ended_links) await store.updateAffiliation(link.id, { active: true })
      await store.setLookupMark("person", rec.person_id, null)
    }
    const person = await store.getPerson(rec.person_id)
    const back = rec.undo.person_before ?? (rec.undo.person_created
      ? { lifecycle_stage: "contact" as LifecycleStage, ...relationshipAndVisibility({ relationship: rec.undo.arrival_relationship }) }
      : undefined)
    if (person && back) {
      const patch: Partial<NewPerson> = {}
      if (person.lifecycle_stage !== back.lifecycle_stage) patch.lifecycle_stage = back.lifecycle_stage
      if (person.relationship !== back.relationship) patch.relationship = back.relationship
      if (person.visibility !== back.visibility) patch.visibility = back.visibility
      if (Object.keys(patch).length) await store.updatePerson(person.id, patch)
    }
  }
  await store.removeTriage(input.activityId)
  return { decision: rec.decision, leadRemoved }
}

/**
 * Personal → business: only the founder decides, and the visibility changes with it. Returns the Person unchanged
 * when it is already business. The service calls this before the lead path, so the lead path never sees a personal
 * Person.
 */
export async function promoteToBusiness(store: CoreStore, person: Person, founder: boolean): Promise<Person> {
  if (person.relationship !== "personal") return person
  if (!founder) throw new CoreRuleError("Only the founder can make a personal contact business.", 400)
  return store.updatePerson(person.id, { relationship: "business", visibility: "business" })
}

// ── Edits ────────────────────────────────────────────────────────────────────────────────────────────────────

/** A Person's own details. Automation (enrichment, agents) never writes them. */
export const ADDRESS_BOOK_PERSON_FIELDS = ["name", "emails", "phones", "title", "notes", "address_book"] as const
/** Those the phone holds too: an edit to one is stamped, for latest edit wins. Notes are the CRM's alone. */
const PHONE_PERSON_FIELDS = ADDRESS_BOOK_PERSON_FIELDS.filter((f) => f !== "notes")

/** Null when an automated patch may be written; otherwise the fields it may not touch. */
export function automationPatchRefusal(patch: Record<string, unknown>): string | null {
  const touched = ADDRESS_BOOK_PERSON_FIELDS.filter((f) => f in patch)
  return touched.length ? `Automation never edits address-book fields (${touched.join(", ")}); enrich the Organization instead.` : null
}

/**
 * Edit a stored Person. Refuses a backward move from `customer` (clients never revert) and, for anyone but the
 * founder, any change to a private Person or to `relationship`. When `byPerson` is set and a field the phone holds too
 * changes, the edit time is stamped for latest-edit-wins against Google.
 */
export async function editPerson(
  store: CoreStore,
  id: string,
  patch: Partial<NewPerson>,
  opts: { founder: boolean; byPerson: boolean },
): Promise<Person> {
  const current = await store.getPerson(id)
  if (!current || current.merged_into) throw new CoreRuleError("Not found", 404)
  if (effectiveVisibility(current) === "private" && !opts.founder) throw new CoreRuleError("Not found", 404)
  // A Lookup record is out of the CRM: it is restored first, then edited.
  if (isInLookup(current)) throw new CoreRuleError("Not found", 404, "in_lookup")
  if (!opts.byPerson) {
    const refusal = automationPatchRefusal(patch as Record<string, unknown>)
    if (refusal) throw new CoreRuleError(refusal)
  }
  const stageRefusal = stageMoveRefusal(current.lifecycle_stage, patch.lifecycle_stage)
  if (stageRefusal) throw new CoreRuleError(stageRefusal, 409)
  const next: Partial<NewPerson> = { ...patch }
  if ("relationship" in patch || "visibility" in patch) {
    const wantsRelationship = patch.relationship ?? current.relationship
    if (wantsRelationship !== current.relationship && !opts.founder) {
      throw new CoreRuleError("Only the founder can change whether a contact is personal or business.", 400)
    }
    const rv = relationshipAndVisibility({ relationship: wantsRelationship, visibility: patch.visibility ?? current.visibility })
    next.relationship = rv.relationship
    next.visibility = rv.visibility
  }
  // Leads and clients are business: a personal contact stays at the contact stage until the founder promotes it.
  if ((next.relationship ?? current.relationship) === "personal" && (next.lifecycle_stage ?? current.lifecycle_stage) !== "contact") {
    throw new CoreRuleError("A lead or client is a business contact; make this person business first.", 400)
  }
  if (opts.byPerson && PHONE_PERSON_FIELDS.some((f) => f in patch)) next.address_book_edited_at = now()
  return store.updatePerson(id, next)
}

// ── Merge ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The only way two People become one: an explicit call, logged in the merge record. The absorbed Person is kept
 * and marked `merged_into`, never deleted. Consent is the safer of the two: a withdrawal on either side holds.
 * Coldness is the safer of the two as well (M15): when either Person's first-touch source is cold (`COLD_LEAD_SOURCES`:
 * prospected, partner), the kept Person is cold, with that Person's source, country and location, so a merge can never
 * take a contact out of the US-only cold gate or its field lock. The reads, the checks and every write are one
 * transaction (`CoreStore.mergePeopleAtomically`).
 */
export async function mergePeople(store: CoreStore, keepId: string, absorbId: string, actor: string, founder = false): Promise<Person> {
  if (keepId === absorbId) throw new CoreRuleError("A person cannot be merged into itself.")
  return store.mergePeopleAtomically(keepId, absorbId, (keep, absorb) => planPersonMerge(keep, absorb, actor, founder))
}

/** The cold-gate inputs the kept Person carries after a merge: the cold side's, when only one side is cold. */
export function coldGateAfterMerge(
  keep: Pick<Person, "source" | "country" | "location">,
  absorb: Pick<Person, "source" | "country" | "location">,
): Pick<Person, "source" | "country" | "location"> {
  const keepCold = COLD_LEAD_SOURCES.has(keep.source)
  const absorbCold = COLD_LEAD_SOURCES.has(absorb.source)
  const from = !keepCold && absorbCold ? absorb : keep
  return { source: from.source, country: from.country, location: from.location }
}

/** Decides a merge from the two stored People (pure). Throws CoreRuleError to refuse. */
export function planPersonMerge(keep: Person | null, absorb: Person | null, actor: string, founder = false): PersonMergePlan {
  if (!keep || !absorb) throw new CoreRuleError("Both people must be stored records.", 404)
  if (keep.id === absorb.id) throw new CoreRuleError("A person cannot be merged into itself.")
  // A private Person is invisible to everyone but the founder: say "not found", not "private".
  if (!founder && (effectiveVisibility(keep) === "private" || effectiveVisibility(absorb) === "private")) {
    throw new CoreRuleError("Both people must be stored records.", 404)
  }
  // Personal details never move into a business record by a merge: the founder promotes the personal one first.
  if (keep.relationship !== absorb.relationship) {
    throw new CoreRuleError("A personal and a business contact cannot be merged; make the personal one business first.", 409)
  }
  if (keep.merged_into || absorb.merged_into) throw new CoreRuleError("One of these people was already merged.", 409)
  // A Lookup record is out of the CRM: restore it first, then merge.
  if (isInLookup(keep) || isInLookup(absorb)) throw new CoreRuleError("Both people must be stored records.", 404, "in_lookup")

  const emails = Array.from(new Set([...keep.emails, ...absorb.emails]))
  const moved = absorb.emails.filter((e) => !keep.emails.includes(e))
  const consent =
    keep.consent.email.status === "withdrawn" || absorb.consent.email.status === "withdrawn"
      ? keep.consent.email.status === "withdrawn"
        ? keep.consent
        : absorb.consent
      : mergeConsent(keep.consent, absorb.consent)
  const gate = coldGateAfterMerge(keep, absorb)
  return {
    keepPatch: {
      emails,
      phones: Array.from(new Set([...keep.phones, ...absorb.phones])),
      roles: Array.from(new Set([...keep.roles, ...absorb.roles])),
      lifecycle_stage: laterStage(keep.lifecycle_stage, absorb.lifecycle_stage),
      consent,
      legacy_refs: [...keep.legacy_refs, ...absorb.legacy_refs],
      // Written only when the merge changes them; an undefined country or location then clears the warm side's.
      ...(gate.source !== keep.source ? gate : {}),
    },
    moved,
    record: { kind: "person", kept_id: keep.id, absorbed_id: absorb.id, by: actor, at: now(), moved: { emails: moved } },
  }
}

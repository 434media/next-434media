// The Google Contacts sync: the CRM is the system of record, and the sync reads the founder's phone (spec, "The Google
// Contacts sync: one way, from the phone"). It reads and never writes: write-back to the phone was retired by the founder
// (2026-12-15, TSK-117), and the API it is given has no call that could change a contact.
//
//   1. Import, once: every current contact is saved as a Person, `personal` unless it carries the "Business" label
//      (or its email already belongs to a business record here, which an import must never hide). Saved directly:
//      the import does not fill the inbox.
//   2. Then incremental: people.connections.list with the syncToken. A changed contact that is linked to a Person
//      is merged, latest edit wins, with whatever was overwritten kept in the Person's activity history. A new
//      contact waits in the inbox (`personal`, or `business` when labeled), and only a person's decision stores it.
//      An expired token means a full listing; only contacts changed since the last sync arrive from it, so a
//      dismissed contact comes back only if it was edited on the phone.
//
// What comes over is the name, emails, phones, job title and labels, and nothing else (the founder's rule of 2026-12-28;
// lib/core-model/address-book.ts). fromGooglePerson drops the rest before this module sees it, so nothing here can store,
// compare or log it. A record from before the rule keeps what it already holds until a person trims it
// (lib/core-model/contact-trim.ts), and a Person's `notes` are theirs from the CRM: no run writes them.
//
// The Lookup and the company rule (TSK-117):
//   - a Person in the Lookup (lib/core-model/lookup-mark.ts) stays in every index a run builds (`all()` includes them),
//     so a contact that matches one by email or link is linked to it, never imported again as a new Person, and the
//     run never clears the mark: no patch here carries `archived` (NewPerson leaves it out).
//   - the phone's company field never makes an Organization (lib/core-model/company-rule.ts). The import takes a
//     business contact's company from a business email domain only; a change to the field on the phone changes nothing.
//
// Every dependency is injected (lib/google-contacts/server.ts wires Firestore and the People API), so the rules are
// tested offline in lib/__tests__/google-contacts.test.ts and lib/__tests__/core-model-lookup.test.ts.

import type { CohortLike } from "@/lib/prospecting/cohort-match"
import type { GoogleLink, Person, Relationship } from "@/types/core-model"
import {
  emptyAddressBook,
  keepStoredDetails,
  mergeLatestEditWins,
  personFieldsFromBook,
  type FieldChange,
} from "@/lib/core-model/address-book"
import { normalizeEmail } from "@/lib/core-model/identity"
import { effectiveVisibility } from "@/lib/core-model/visibility"
import { DuplicateError, recordArrival, type CoreStore, type NewPerson } from "@/lib/core-model/service"
import { GcError } from "./client"
import {
  contactFromBook,
  fromGooglePerson,
  relationshipFromLabels,
  type GooglePerson,
  type MappedContact,
} from "./mapping"

export const SYNC_ACTOR = "google-contacts-sync"

export interface ContactGroup {
  resourceName: string
  name: string
  groupType?: string
}

/** The People API calls the sync makes: two reads (lib/google-contacts/client.ts, allow-listed). */
export interface PeopleApi {
  list(opts: { pageToken?: string; syncToken?: string }): Promise<{ connections: GooglePerson[]; nextPageToken?: string; nextSyncToken?: string }>
  /** The contact groups, for the names of the labels a contact carries. */
  listGroups(): Promise<ContactGroup[]>
}

/** A phone arrival waiting for a decision. Kept only until someone decides; a dismissal removes it. */
export interface PendingArrival {
  resource_name: string
  etag: string
  update_time?: string
  contact_source?: { id: string; etag: string }
  book: MappedContact["book"]
  groups: string[]
  relationship: Relationship
  arrived_at: string
}

export interface PendingStore {
  get(resourceName: string): Promise<PendingArrival | null>
  put(arrival: PendingArrival): Promise<void>
  remove(resourceName: string): Promise<void>
}

export type SyncPhase = "import" | "sync" | "resync"

export interface SyncState {
  phase: SyncPhase
  page_token?: string
  sync_token?: string
  /** When the last complete pass finished. A full resync takes as arrivals only contacts changed after it. */
  last_synced_at?: string
  last_run_at?: string
  last_result?: SyncResult
}

export interface SyncStateStore {
  read(): Promise<SyncState>
  write(state: SyncState): Promise<void>
}

export interface PeopleIndex {
  /** Kept for single lookups outside a run; a run uses its own index built once from `all()`. */
  byResourceName(resourceName: string): Promise<Person | null>
  /**
   * Every stored Person, read once at the start of a run to build its indexes. Includes People in the Lookup, so the
   * phone never re-imports someone who was moved there.
   */
  all(): Promise<Person[]>
  /** Emails that already belong to a business record (stored or read from an old collection). */
  knownBusinessEmails(): Promise<Set<string>>
}

export interface SyncDeps {
  api: PeopleApi
  store: CoreStore
  people: PeopleIndex
  pending: PendingStore
  state: SyncStateStore
  cohorts: CohortLike[]
  now(): string
  /**
   * ms budget for one run. Checked before every contact, so a run stops mid-page with time to save; the next run
   * re-reads that page and skips what is done. Keep it well under the caller's maxDuration.
   */
  budgetMs?: number
  nowMs?(): number
}

export interface SyncResult {
  phase: SyncPhase
  imported: number
  linked: number
  updated: number
  arrivals: number
  deleted_in_google: number
  skipped: number
  /** People a cut-off run had created without their Google link, linked now instead of copied. */
  relinked: number
  errors: string[]
  done: boolean
  /** True when the run stopped on its time budget; the next run continues from the saved page. */
  stopped_on_budget: boolean
}

const emptyResult = (phase: SyncPhase): SyncResult => ({
  phase,
  imported: 0,
  linked: 0,
  updated: 0,
  arrivals: 0,
  deleted_in_google: 0,
  skipped: 0,
  relinked: 0,
  errors: [],
  done: false,
  stopped_on_budget: false,
})

function linkOf(m: MappedContact, now: string): GoogleLink {
  return {
    resource_name: m.resource_name,
    etag: m.etag,
    contact_source: m.contact_source,
    update_time: m.update_time,
    snapshot: m.book,
    synced_at: now,
  }
}

const later = (a?: string, b?: string) => (Date.parse(a ?? "") || 0) > (Date.parse(b ?? "") || 0)

// ── Import ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The relationship an imported contact gets: business when labeled, or when its email is already business here. */
export function importRelationship(m: MappedContact, knownBusiness: ReadonlySet<string>): Relationship {
  if (relationshipFromLabels(m.book.labels) === "business") return "business"
  return m.book.emails.some((e) => knownBusiness.has(normalizeEmail(e.value))) ? "business" : "personal"
}

async function importOne(deps: SyncDeps, m: MappedContact, ctx: RunCtx): Promise<void> {
  if (m.deleted || !m.resource_name) return
  if (ctx.byRn.has(m.resource_name)) {
    // Already imported (an earlier run, or this page before a cut-off): treat it as a change, which is idempotent.
    await incoming(deps, m, "sync", ctx)
    return
  }
  const fields = personFieldsFromBook(m.book)
  if (!fields.name) {
    ctx.result.skipped++
    return
  }
  const now = deps.now()
  // An address already here: link the Google contact to that Person rather than make a second one.
  for (const email of fields.emails) {
    const found = await findByEmail(deps, ctx, email)
    if (!found) continue
    if (found.google) {
      // Two Google contacts share an address: the second waits in the inbox for the founder.
      await putArrival(deps, m, ctx)
      return
    }
    await linkExisting(deps, ctx, found, m, now)
    ctx.result.linked++
    return
  }
  // A Person a cut-off run created from this contact before it could link it (no email, so no address to match
  // on): link it now instead of making a copy.
  const orphan = takeOrphan(ctx, fields.name)
  if (orphan) {
    await linkExisting(deps, ctx, orphan, m, now)
    ctx.result.relinked++
    return
  }
  const relationship = importRelationship(m, ctx.knownBusiness)
  try {
    // The Google link is written with the Person in one write, so a run cut off here leaves no unlinked copy.
    const { person, activity } = await recordArrival(
      deps.store,
      {
        type: "google_contact",
        source: "google_contacts",
        occurred_at: m.update_time ?? now,
        contact: contactFromBook(m.book, fields.name),
        summary: "Imported from Google Contacts",
        created_by: SYNC_ACTOR,
        stage: "contact",
        relationship,
        allowPrivate: true,
        // His own address book: a contact he labelled as business opens their company, as any business arrival does.
        opensCompany: true,
        // A Person in the Lookup claimed this address after the run read its index: link to them, keep the mark.
        allowLookup: true,
        address_book: m.book,
        google: linkOf(m, now),
      },
      deps.cohorts,
    )
    // A Person matched by email at the store (claimed after this run read its index) has no link yet: link it.
    indexPerson(ctx, person.google ? person : await deps.store.updatePerson(person.id, { address_book: person.address_book ?? m.book, google: linkOf(m, now) }))
    // Saved directly: the import never fills the inbox.
    await deps.store.recordTriage({ id: activity.id, decision: "save", by: SYNC_ACTOR, at: now, person_id: person.id })
    ctx.result.imported++
  } catch (err) {
    if (err instanceof DuplicateError) {
      await putArrival(deps, m, ctx)
      return
    }
    throw err
  }
}

async function linkExisting(deps: SyncDeps, ctx: RunCtx, person: Person, m: MappedContact, now: string) {
  const updated = await deps.store.updatePerson(person.id, { address_book: person.address_book ?? m.book, google: linkOf(m, now) })
  indexPerson(ctx, updated)
}

/** The run's indexes: who is linked to which contact, who holds which email, and unlinked sync-made People. */
function indexPerson(ctx: RunCtx, p: Person) {
  if (p.merged_into) return
  if (p.google?.resource_name) ctx.byRn.set(p.google.resource_name, p.id)
  for (const e of p.emails) if (!ctx.byEmail.has(e)) ctx.byEmail.set(e, p.id)
  if (!p.google && p.source === "google_contacts" && p.added_by === SYNC_ACTOR && p.emails.length === 0) {
    const k = p.name.trim().toLowerCase()
    ctx.orphans.set(k, [...(ctx.orphans.get(k) ?? []), p])
  }
}

function takeOrphan(ctx: RunCtx, name: string): Person | undefined {
  return ctx.orphans.get(name.trim().toLowerCase())?.shift()
}

async function findByEmail(deps: SyncDeps, ctx: RunCtx, email: string): Promise<Person | null> {
  const id = ctx.byEmail.get(normalizeEmail(email))
  return id ? deps.store.getPerson(id) : null
}

async function findLinked(deps: SyncDeps, ctx: RunCtx, resourceName: string): Promise<Person | null> {
  const id = ctx.byRn.get(resourceName)
  return id ? deps.store.getPerson(id) : null
}

// ── Incoming changes ────────────────────────────────────────────────────────────────────────────────────────────

async function putArrival(deps: SyncDeps, m: MappedContact, ctx: RunCtx) {
  const prior = await deps.pending.get(m.resource_name)
  await deps.pending.put({
    resource_name: m.resource_name,
    etag: m.etag,
    update_time: m.update_time,
    contact_source: m.contact_source,
    book: m.book,
    groups: m.groups,
    // Phone arrivals are personal unless labeled Business (fails safe).
    relationship: relationshipFromLabels(m.book.labels),
    arrived_at: prior?.arrived_at ?? deps.now(),
  })
  if (!prior) ctx.result.arrivals++
}

/** Write an address-book change to the Person's history, kept out of the inbox. */
async function recordChange(deps: SyncDeps, person: Person, summary: string, change: FieldChange[]) {
  const at = deps.now()
  const activity = await deps.store.createActivity({
    type: "address_book_change",
    source: "google_contacts",
    occurred_at: at,
    contact: { name: person.name },
    person_id: person.id,
    summary,
    // Firestore refuses `undefined`; a missing value is kept as null.
    change: change.map((c) => ({ ...c, before: c.before ?? null, after: c.after ?? null })),
    visibility: effectiveVisibility(person),
    created_by: SYNC_ACTOR,
  })
  await deps.store.recordTriage({ id: activity.id, decision: "save", by: SYNC_ACTOR, at, person_id: person.id })
}

/**
 * Merge a Google contact into its linked Person (latest edit wins). Returns the Person as stored after the merge.
 */
async function mergeIntoPerson(deps: SyncDeps, person: Person, m: MappedContact, ctx: RunCtx): Promise<Person> {
  const g = person.google as GoogleLink
  const crm = person.address_book ?? g.snapshot ?? emptyAddressBook()
  const r = mergeLatestEditWins({
    crm,
    snapshot: g.snapshot ?? emptyAddressBook(),
    google: m.book,
    crmEditedAt: person.address_book_edited_at,
    googleUpdatedAt: m.update_time,
  })
  // Unchanged since the last read (same etag, nothing to merge): no write. A page read again after a cut-off run
  // costs a lookup per contact, not a write.
  if (g.etag === m.etag && !r.changes.length && !g.deleted_at) return person
  const link = linkOf(m, deps.now())
  const patch: Partial<NewPerson> = {
    address_book: keepStoredDetails(person.address_book, r.book),
    google: { ...link, snapshot: keepStoredDetails(g.snapshot, link.snapshot) },
  }
  const googleWon = r.changes.filter((c) => c.winner === "google").map((c) => c.field)
  if (googleWon.length) {
    const f = personFieldsFromBook(r.book)
    if (googleWon.includes("name") && f.name) patch.name = f.name
    if (googleWon.includes("phones")) patch.phones = f.phones
    if (googleWon.includes("organizations")) patch.title = f.title
    if (googleWon.includes("emails")) patch.emails = Array.from(new Set([...person.emails, ...f.emails]))
  }
  let updated: Person
  try {
    updated = await deps.store.updatePerson(person.id, patch)
  } catch (err) {
    // An address in Google already belongs to another Person here: keep the Person's own list.
    if (!(err instanceof DuplicateError)) throw err
    const { emails: _e, ...rest } = patch
    updated = await deps.store.updatePerson(person.id, rest)
  }
  if (r.changes.length) {
    const winners = new Set(r.changes.map((c) => c.winner))
    const who = winners.size === 2 ? "phone and CRM" : winners.has("google") ? "phone" : "CRM"
    await recordChange(deps, updated, `Address book: ${r.changes.length} field${r.changes.length === 1 ? "" : "s"} changed (latest edit won: ${who})`, r.changes)
    ctx.result.updated++
  }
  return updated
}

async function incoming(deps: SyncDeps, m: MappedContact, mode: "sync" | "resync", ctx: RunCtx): Promise<void> {
  if (!m.resource_name) return
  const person = await findLinked(deps, ctx, m.resource_name)
  if (m.deleted) {
    // Never deleted here either: the Person is kept and marked; a waiting arrival is simply forgotten.
    if (person?.google && !person.google.deleted_at) {
      await deps.store.updatePerson(person.id, { google: { ...person.google, deleted_at: deps.now() } })
      await recordChange(deps, person, "Deleted in Google Contacts; kept here", [])
      ctx.result.deleted_in_google++
    }
    if (await deps.pending.get(m.resource_name)) await deps.pending.remove(m.resource_name)
    return
  }
  if (person?.google) {
    await mergeIntoPerson(deps, person, m, ctx)
    return
  }
  if (await deps.pending.get(m.resource_name)) {
    await putArrival(deps, m, ctx)
    return
  }
  if (mode === "resync" && !later(m.update_time, ctx.lastSyncedAt)) return
  if (!personFieldsFromBook(m.book).name) {
    ctx.result.skipped++
    return
  }
  await putArrival(deps, m, ctx)
}

// ── One run ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface RunCtx {
  state: SyncState
  result: SyncResult
  byRn: Map<string, string>
  byEmail: Map<string, string>
  orphans: Map<string, Person[]>
  groupNames: Map<string, string>
  knownBusiness: Set<string>
  lastSyncedAt?: string
}

/** One run of the sync, within the time budget: continue the import or the incremental sync from where the last run stopped. */
export async function runSync(deps: SyncDeps): Promise<SyncResult> {
  const nowMs = deps.nowMs ?? (() => Date.now())
  const started = nowMs()
  const budget = deps.budgetMs ?? 200_000
  const outOfTime = () => nowMs() - started >= budget
  const state = await deps.state.read()
  const result = emptyResult(state.phase)
  const groups = await deps.api.listGroups()
  const userGroups = groups.filter((g) => !g.groupType || g.groupType === "USER_CONTACT_GROUP")
  const ctx: RunCtx = {
    state,
    result,
    groupNames: new Map(userGroups.map((g) => [g.resourceName, g.name])),
    knownBusiness: state.phase === "import" ? await deps.people.knownBusinessEmails() : new Set(),
    lastSyncedAt: state.last_synced_at,
    byRn: new Map(),
    byEmail: new Map(),
    orphans: new Map(),
  }
  // One read of the stored people per run, instead of a query per contact.
  for (const p of await deps.people.all()) indexPerson(ctx, p)
  const save = async () => {
    state.last_run_at = deps.now()
    state.last_result = { ...result, phase: state.phase }
    await deps.state.write(state)
  }

  try {
    let more = true
    while (more && !outOfTime()) {
      const listing = state.phase === "sync" ? { syncToken: state.sync_token, pageToken: state.page_token } : { pageToken: state.page_token }
      let page: Awaited<ReturnType<PeopleApi["list"]>>
      try {
        page = await deps.api.list(listing)
      } catch (err) {
        if (err instanceof GcError && err.code === "expired_sync_token" && state.phase === "sync") {
          // Full resync: only contacts changed since the last complete pass become arrivals.
          state.phase = "resync"
          state.page_token = undefined
          state.sync_token = undefined
          continue
        }
        throw err
      }
      for (const raw of page.connections ?? []) {
        // Checked before every contact: a page is never allowed to outrun the budget. The page token is not moved,
        // so the next run reads this page again and skips the contacts already done (they are in the index).
        if (outOfTime()) {
          result.stopped_on_budget = true
          more = false
          break
        }
        const m = fromGooglePerson(raw, ctx.groupNames)
        if (state.phase === "import") await importOne(deps, m, ctx)
        else await incoming(deps, m, state.phase === "resync" ? "resync" : "sync", ctx)
      }
      if (result.stopped_on_budget) {
        await save()
        break
      }
      if (page.nextPageToken) {
        state.page_token = page.nextPageToken
      } else {
        state.page_token = undefined
        state.sync_token = page.nextSyncToken ?? state.sync_token
        state.phase = "sync"
        state.last_synced_at = deps.now()
        more = false
        result.done = true
      }
      await save()
    }
  } catch (err) {
    result.errors.push(err instanceof GcError ? err.code : err instanceof Error ? err.name : "error")
    await save()
    throw err
  }
  await save()
  return result
}

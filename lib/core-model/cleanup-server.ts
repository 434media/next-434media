// The Cleanup screen's server half (TSK-117; the plan's section 4): gather the classifier's inputs, store a plan as one
// run, move a run's records into the Lookup in batches, and undo a run. Founder only: every caller is a route under
// app/api/admin/core/cleanup/ that awaits requireFounder first. The classifier itself is pure (./cleanup.ts).
//
//   - A plan writes no contact. It stores `crm_cleanup_runs/<run>` (status `proposed`, the counts and the one counts
//     line) and the records to move in `items/<chunk>` (ids, reasons and the links to end; no names, emails or phones).
//     A new plan supersedes an older one still proposed, so Move always runs the plan the founder last saw.
//   - Move runs at most 200 records a click, each through moveToLookup (./lookup-move.ts): one transaction per record,
//     refused if someone else moved it first. A lease on the run lets one batch run at a time. A failure stops the run
//     where it is; Move again resumes there, and a record already moved by this run is counted, not moved twice.
//   - A record read from an old list has no stored copy to mark, so its move saves one first (./old-records.ts), stamped
//     with the run in the same write. A batch that stopped in between finishes that copy: its links, noted before it was
//     saved, then its mark. A copy without the stamp, or changed since, is someone's edit, and is left alone.
//   - Each record moved writes `moves/<kind>_<id>`: what it ended and the notes it wrote.
//   - Undo restores, 200 a click, every record still marked with this run's id (restoreFromLookup), so a record someone
//     already restored by hand is left as it is. Notes written by the move stay, as history.

import { getDb } from "@/lib/firebase-admin"
import { getLeads } from "@/lib/firestore-leads"
import { getAllTasks, getClients, getPMRecords, getSalesReps } from "@/lib/firestore-crm"
import { getContactForms } from "@/lib/firestore-contact-forms"
import { getPMEventsFromFirestore, getSpeakersFromFirestore, getVendorsFromFirestore } from "@/lib/firestore-project-management"
import { invalidateAffiliations, listAffiliations } from "@/lib/firestore-affiliations"
import { invalidateOrganizations } from "@/lib/firestore-organizations"
import { invalidatePeople } from "@/lib/firestore-people"
import { CRM_COLLECTIONS } from "@/types/crm-types"
import type { Affiliation, LookupReason, Organization, Person } from "@/types/core-model"
import { classifyCleanup, countsLine, type CleanupCounts, type CleanupSources } from "./cleanup"
import { firestoreCoreStore } from "./firestore-store"
import { domainFromEmail, isOwnDomain } from "./identity"
import { safeDocId } from "./firestore-util"
import { isInLookup, normalizeArchivedMark } from "./lookup-mark"
import { moveToLookup, restoreFromLookup, type LookupKind } from "./lookup-move"
import { oldOrganizationIds, saveOldOrganization, saveOldPerson } from "./old-records"
import { getCoreView, getLookupView, rebuildVisibleCoreView, type BuiltCoreView, type Viewer } from "./read"
import { CoreRuleError, DuplicateError } from "./service"
import { canSee, effectiveVisibility } from "./visibility"

export const CLEANUP_BATCH = 200
const CHUNK = 400
const CONCURRENCY = 8
const LEASE_MS = 5 * 60 * 1000

export type CleanupRunStatus = "proposed" | "superseded" | "running" | "stopped" | "done" | "undoing" | "undone"

/** One record a run moves. */
export interface CleanupItem {
  kind: LookupKind
  id: string
  reason: LookupReason
  /** Links to end with the move (a phone-note organization's links to people who stay). */
  end_links?: string[]
  /** People who stay and keep the phone note's text. */
  note_people?: string[]
  /** The phone note's text (the organization's name as the phone held it). */
  note?: string
  /** `id` is the id a record from an old list is read under; the move saves a stored copy. */
  old_list?: true
}

export interface CleanupBatch {
  at: string
  by: string
  action: "move" | "undo"
  done: number
  skipped: number
  error?: string
}

export interface CleanupRun {
  id: string
  kind: "move"
  status: CleanupRunStatus
  created_at: string
  created_by: string
  counts: CleanupCounts
  line: string
  /** How many addresses and domains the inbox scan supplied (the lists themselves are not kept). */
  inputs: { two_way_emails: number; two_way_domains: number; two_way_names?: number; customer_names?: number; reviewed_ids?: number }
  total: number
  chunks: number
  cursor: number
  moved: number
  skipped: number
  restored: number
  batches: CleanupBatch[]
  started_at?: string
  finished_at?: string
  undone_at?: string
  error?: string
  lease_until?: string
}

const runs = () => getDb().collection(CRM_COLLECTIONS.CLEANUP_RUNS)
const lower = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "")

/**
 * What the caller supplies: the inbox scan's two-way addresses, domains and names, QuickBooks' recent customers (names and
 * domains), and the ids of the records someone read and left out (./cleanup.ts, `reviewedIds`).
 */
export interface ScanLists {
  two_way_emails: string[]
  two_way_domains: string[]
  two_way_names: string[]
  customer_names: string[]
  reviewed_ids: string[]
}

/**
 * The classifier's inputs from the old collections. Each read fails loudly: a plan made without one of them would
 * move people a missing source ties, so a failed read stops the plan rather than shrinking the ties.
 */
export async function gatherCleanupSources(scan: ScanLists): Promise<CleanupSources> {
  const [leads, clients, forms, tasks, events, vendors, speakers, reps, pmRecords, roster] = await Promise.all([
    getLeads(),
    getClients({ fresh: true }),
    getContactForms(),
    getAllTasks(),
    getPMEventsFromFirestore(),
    getVendorsFromFirestore(),
    getSpeakersFromFirestore(),
    getSalesReps({ fresh: true }),
    getPMRecords(),
    getDb().collection("crm_team_members").get(),
  ])
  const sourceEmails: string[] = []
  const namedDomains: string[] = []
  const namedOrganizations: string[] = [...scan.customer_names]
  // Tie I: who is a client, an open lead or a recent customer now.
  const currentNames: string[] = [...scan.customer_names]
  const currentDomains: string[] = [...scan.customer_names]
  const currentEmails: string[] = []
  // Companies named by today's work, without the old lists: what holds a company read from one.
  const firmDomains: string[] = []
  const firmOrganizations: string[] = [...scan.customer_names]
  // Tie H: a phone contact often lacks the email its client, lead or project record holds.
  const matchNames: string[] = [...scan.two_way_names]
  const matchPhones: string[] = []
  const alsoMatch = (name?: unknown, phone?: unknown) => {
    if (typeof name === "string") matchNames.push(name)
    if (typeof phone === "string") matchPhones.push(phone)
  }
  for (const l of leads) {
    sourceEmails.push(l.email)
    alsoMatch(l.name, l.phone)
    if (l.status !== "archived") {
      if (l.company) currentNames.push(l.company)
      if (l.email) {
        currentDomains.push(l.email)
        currentEmails.push(l.email)
      }
    }
    if (l.company) namedOrganizations.push(l.company)
  }
  for (const c of clients) {
    if (c.email) sourceEmails.push(c.email)
    alsoMatch(c.name, c.phone)
    for (const x of c.contacts ?? []) {
      if (x.email) sourceEmails.push(x.email)
      alsoMatch(`${x.first_name ?? ""} ${x.last_name ?? ""}`, x.phone)
    }
    if (c.company_name) namedOrganizations.push(c.company_name)
    if (c.website) namedDomains.push(c.website)
    if (c.email) namedDomains.push(c.email)
    if (c.status === "active" || (c.is_opportunity && c.disposition !== "closed_lost")) {
      if (c.company_name) currentNames.push(c.company_name)
      for (const d of [c.website, c.email, ...(c.contacts ?? []).map((x) => x.email)]) if (d) currentDomains.push(d)
      for (const e of [c.email, ...(c.contacts ?? []).map((x) => x.email)]) if (e) currentEmails.push(e)
    }
  }
  for (const f of forms) {
    sourceEmails.push(f.email)
    alsoMatch(`${f.firstName ?? ""} ${f.lastName ?? ""}`)
  }

  const taskPersonIds: string[] = []
  const taskEmails: string[] = []
  for (const t of tasks) {
    if (t.next_owner?.person_id) taskPersonIds.push(t.next_owner.person_id)
    taskEmails.push(...(t.tagged_users ?? []))
    const sent = (t as { sent?: { to?: unknown } }).sent
    if (Array.isArray(sent?.to)) taskEmails.push(...sent.to.filter((x): x is string => typeof x === "string"))
    if (t.client_name) firmOrganizations.push(t.client_name)
  }

  const projectEmails: string[] = []
  for (const e of events) {
    for (const c of e.client_contacts ?? []) {
      if (c.email) projectEmails.push(c.email)
      alsoMatch(c.name, c.phone)
      if (c.company) firmOrganizations.push(c.company)
    }
  }
  for (const v of [...vendors, ...speakers]) {
    if (v.email) projectEmails.push(v.email)
    alsoMatch(v.name, v.phone)
    if (v.company) firmOrganizations.push(v.company)
    if (v.website) firmDomains.push(v.website)
  }
  for (const r of pmRecords) if (r.client_name) firmOrganizations.push(r.client_name)

  for (const r of reps) alsoMatch(r.name, r.phone)
  for (const d of roster.docs) alsoMatch((d.data() as { name?: unknown }).name)
  const teamEmails = [
    ...reps.map((r) => r.email),
    ...roster.docs.map((d) => (d.data() as { email?: unknown }).email).filter((e): e is string => typeof e === "string"),
  ]
  return {
    sourceEmails,
    taskPersonIds,
    taskEmails,
    twoWayEmails: scan.two_way_emails,
    twoWayDomains: scan.two_way_domains,
    projectEmails,
    teamEmails,
    matchNames,
    matchPhones,
    currentNames,
    // 434's own domain is on test sign-ups and staff rows, never a client.
    currentDomains: currentDomains.filter((d) => !isOwnDomain(d) && !isOwnDomain(domainFromEmail(d))),
    currentEmails,
    reviewedIds: scan.reviewed_ids,
    firmDomains,
    firmOrganizations,
    namedDomains: [...namedDomains, ...firmDomains],
    namedOrganizations: [...namedOrganizations, ...firmOrganizations],
  }
}

function itemsOf(plan: ReturnType<typeof classifyCleanup>, orgNames: Map<string, string>): CleanupItem[] {
  const items: CleanupItem[] = []
  for (const d of [...plan.people, ...plan.organizations]) {
    if (d.decision !== "move" || !d.reason) continue
    const item: CleanupItem = { kind: d.kind, id: d.id, reason: d.reason, ...(d.old_list ? { old_list: true as const } : {}) }
    if (d.end_links?.length) item.end_links = d.end_links
    if (d.note_people?.length) {
      item.note_people = d.note_people
      item.note = orgNames.get(d.id) ?? ""
    }
    items.push(item)
  }
  return items
}

/** Make a plan: classify the whole view as the founder sees it and store it as a proposed run. Writes no contact. */
export async function planCleanup(input: {
  actor: string
  viewer: Viewer
  now?: string
} & ScanLists): Promise<CleanupRun> {
  const now = input.now ?? new Date().toISOString()
  const sources = await gatherCleanupSources(input)
  // Built fresh, so a plan never classifies a view from before the last write.
  const view = await rebuildVisibleCoreView(input.viewer)
  const lookup = await getLookupView(input.viewer)
  const plan = classifyCleanup(view, sources, now)
  plan.counts.already_in_lookup = {
    people: lookup.people.filter((p) => !p.read_only).length,
    organizations: lookup.organizations.filter((o) => !o.read_only).length,
  }
  const items = itemsOf(plan, new Map(view.organizations.map((o) => [o.id, o.name])))
  const ref = runs().doc()
  const run: CleanupRun = {
    id: ref.id,
    kind: "move",
    status: "proposed",
    created_at: now,
    created_by: input.actor,
    counts: plan.counts,
    line: countsLine(plan.counts),
    inputs: { two_way_emails: input.two_way_emails.length, two_way_domains: input.two_way_domains.length, two_way_names: input.two_way_names.length, customer_names: input.customer_names.length, reviewed_ids: input.reviewed_ids.length },
    total: items.length,
    chunks: Math.ceil(items.length / CHUNK),
    cursor: 0,
    moved: 0,
    skipped: 0,
    restored: 0,
    batches: [],
  }
  // The items first, the run last: a run document only exists once all its items do.
  for (let c = 0; c < run.chunks; c++) {
    await ref.collection("items").doc(String(c).padStart(4, "0")).set({ items: items.slice(c * CHUNK, (c + 1) * CHUNK) })
  }
  const older = await runs().where("status", "==", "proposed").get()
  const batch = getDb().batch()
  for (const d of older.docs) batch.update(d.ref, { status: "superseded" })
  batch.set(ref, stripId(run))
  await batch.commit()
  return run
}

function stripId(run: CleanupRun): Omit<CleanupRun, "id"> {
  const rest: Partial<CleanupRun> = { ...run }
  delete rest.id
  return rest as Omit<CleanupRun, "id">
}

function readRun(id: string, raw: FirebaseFirestore.DocumentData | undefined): CleanupRun | null {
  return raw ? ({ ...(raw as Omit<CleanupRun, "id">), id } as CleanupRun) : null
}

/** The latest runs, newest first, without their items. */
export async function listCleanupRuns(limit = 10): Promise<CleanupRun[]> {
  const snap = await runs().orderBy("created_at", "desc").limit(limit).get()
  return snap.docs.map((d) => {
    const run = readRun(d.id, d.data())!
    delete run.lease_until
    return run
  })
}

/** What the CRM and the Lookup hold now, for the screen's recount: stored records, and those read from the old lists. */
export async function recountCleanup(viewer: Viewer) {
  const view = await rebuildVisibleCoreView(viewer)
  const lookup = await getLookupView(viewer)
  return {
    crm_people: view.people.filter((p) => !p.read_only).length,
    crm_organizations: view.organizations.filter((o) => !o.read_only).length,
    crm_old_people: view.people.filter((p) => p.read_only).length,
    crm_old_organizations: view.organizations.filter((o) => o.read_only).length,
    lookup_people: lookup.people.filter((p) => !p.read_only).length,
    lookup_organizations: lookup.organizations.filter((o) => !o.read_only).length,
  }
}

/** Take the run's lease for one batch, or refuse: another batch is running, or the run is in the wrong state. */
async function claim(runId: string, allowed: CleanupRunStatus[], next: CleanupRunStatus, now: string): Promise<CleanupRun> {
  const ref = runs().doc(runId)
  return getDb().runTransaction(async (tx) => {
    const run = readRun(runId, (await tx.get(ref)).data())
    if (!run) throw new CoreRuleError("No such cleanup run.", 404, "not_found")
    if (!allowed.includes(run.status)) throw new CoreRuleError(`This run is ${run.status}.`, 409, "bad_state")
    if (run.lease_until && run.lease_until > now) throw new CoreRuleError("A batch of this run is still running.", 409, "busy")
    const lease_until = new Date(Date.parse(now) + LEASE_MS).toISOString()
    const patch: Partial<CleanupRun> = { status: next, lease_until }
    if (next === "running" && !run.started_at) patch.started_at = now
    tx.update(ref, patch)
    return { ...run, ...patch }
  })
}

async function readItems(runId: string, from: number, count: number): Promise<CleanupItem[]> {
  const out: CleanupItem[] = []
  const first = Math.floor(from / CHUNK)
  const last = Math.floor((from + count - 1) / CHUNK)
  for (let c = first; c <= last; c++) {
    const snap = await runs().doc(runId).collection("items").doc(String(c).padStart(4, "0")).get()
    const items = ((snap.data()?.items as CleanupItem[] | undefined) ?? []).map((item, i) => ({ item, at: c * CHUNK + i }))
    out.push(...items.filter((x) => x.at >= from && x.at < from + count).map((x) => x.item))
  }
  return out
}

type Outcome = "moved" | "skipped" | { error: string }

/** The view a batch reads old-list records from, and the stored copies that already replace one, by the old id. */
interface OldRecords {
  view: BuiltCoreView
  copies: Map<string, Person | Organization>
}

function oldRecordsOf(view: BuiltCoreView): OldRecords {
  const copies = new Map<string, Person | Organization>()
  for (const r of [...view.people, ...view.organizations]) if (!r.read_only) for (const id of r.supersedes ?? []) copies.set(id, r)
  return { view, copies }
}

type OldLink = Pick<Affiliation, "organization_id" | "role"> & { title: string | null }

/** The stored copy to mark for a record read from an old list, saved now if there is none. Null: leave it alone. */
async function copyOfOldRecord(run: CleanupRun, item: CleanupItem, old: OldRecords, actor: string, viewer: Viewer, now: string): Promise<string | null> {
  const store = firestoreCoreStore
  const note = runs().doc(run.id).collection("moves").doc(`old_${item.kind}_${safeDocId(item.id)}`)
  const copy = old.copies.get(item.id)
  if (copy) {
    // Saved by this run in a batch that stopped before the mark, or by someone's edit since the plan.
    if (copy.saved_by_run !== run.id) return null
    if (isInLookup(copy)) return copy.id
    // Changed since it was saved: someone edited it, or restored it by hand.
    if (copy.updated_at !== copy.created_at) return null
    // The batch may have stopped between the copy and its links; the copy hides the old row's own from the view.
    const links = ((await note.get()).data()?.links as OldLink[] | undefined) ?? []
    for (const l of links) {
      if (await store.findAffiliation(copy.id, l.organization_id, l.role)) continue
      await store.createAffiliation({ person_id: copy.id, organization_id: l.organization_id, role: l.role, title: l.title ?? undefined, active: true })
    }
    return copy.id
  }
  const record = item.kind === "person" ? old.view.people.find((p) => p.id === item.id) : old.view.organizations.find((o) => o.id === item.id)
  if (!record?.read_only || !canSee(record, viewer)) return null
  const links: OldLink[] =
    item.kind === "person"
      ? old.view.affiliations.filter((a) => a.person_id === item.id).map((a) => ({ organization_id: a.organization_id, role: a.role, title: a.title ?? null }))
      : []
  await note.set({ kind: item.kind, old_id: item.id, links, at: now })
  try {
    const saved = item.kind === "person" ? await saveOldPerson(store, old.view, record as Person, actor, run.id) : await saveOldOrganization(store, record as Organization, run.id)
    return saved.id
  } catch (e) {
    // Another record holds the address or domain (an old claim the view does not show): a person sorts that out.
    if (e instanceof DuplicateError) return null
    throw e
  }
}

async function moveOne(run: CleanupRun, planned: CleanupItem, links: Map<string, Affiliation>, old: OldRecords, actor: string, viewer: Viewer, now: string): Promise<Outcome> {
  const store = firestoreCoreStore
  let item = planned
  try {
    if (planned.old_list) {
      const id = await copyOfOldRecord(run, planned, old, actor, viewer, now)
      if (!id) return "skipped"
      item = { ...planned, id }
    } else if (planned.kind === "organization") {
      // Old rows fold into this company by name, and a company in the Lookup is not matched by name: name them on it first.
      const o = old.view.organizations.find((x) => x.id === planned.id)
      const ids = o ? oldOrganizationIds(o) : []
      if (o && ids.some((x) => !o.supersedes?.includes(x))) {
        await store.updateOrganization(o.id, { supersedes: Array.from(new Set([...(o.supersedes ?? []), ...ids])) })
      }
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : "unknown error" }
  }
  const endLinks = (item.end_links ?? []).map((id) => links.get(id)).filter((a): a is Affiliation => !!a && a.active !== false)
  try {
    const mark = await moveToLookup(store, { kind: item.kind, id: item.id, reason: item.reason, via: "cleanup", actor, viewer, run_id: run.id, endLinks })
    const notes: string[] = []
    // A person who stays keeps the phone note's text, written after the move so a refused move writes nothing.
    for (const personId of item.note_people ?? []) {
      const person = await store.getPerson(personId)
      if (!person || !canSee(person, viewer) || !item.note) continue
      const activity = await store.createActivity({
        type: "note",
        source: "manual",
        occurred_at: now,
        contact: { name: person.name, email: person.emails[0] },
        person_id: person.id,
        summary: "Kept as a note: the phone's company field",
        body: item.note,
        visibility: effectiveVisibility(person),
        created_by: actor,
      })
      await store.recordTriage({ id: activity.id, decision: "save", by: actor, at: now, person_id: person.id })
      notes.push(activity.id)
    }
    await runs()
      .doc(run.id)
      .collection("moves")
      .doc(`${item.kind}_${item.id}`)
      .set({ kind: item.kind, id: item.id, at: mark.at, reason: item.reason, ended_links: mark.before.ended_links.map((l) => l.id), note_activity_ids: notes }, { merge: true })
    return "moved"
  } catch (e) {
    if (e instanceof CoreRuleError && e.code === "already_in_lookup") {
      // Moved by this run in a batch that stopped before it was counted: count it now. Otherwise someone else moved it.
      const record = item.kind === "person" ? await store.getPerson(item.id) : await store.getOrganization(item.id)
      return normalizeArchivedMark(record?.archived)?.run_id === run.id ? "moved" : "skipped"
    }
    if (e instanceof CoreRuleError && (e.code === "not_found" || e.code === "merged")) return "skipped"
    return { error: e instanceof Error ? e.message : "unknown error" }
  }
}

export interface CleanupProgress {
  run: CleanupRun
  done: number
  skipped: number
  finished: boolean
}

/** Move the run's next batch. Resumes at the cursor; stops at the first failure and says so. */
export async function moveCleanupBatch(runId: string, actor: string, viewer: Viewer, size = CLEANUP_BATCH): Promise<CleanupProgress> {
  const now = new Date().toISOString()
  const run = await claim(runId, ["proposed", "running", "stopped"], "running", now)
  invalidateAffiliations()
  const links = new Map((await listAffiliations()).map((a) => [a.id, a]))
  const items = await readItems(runId, run.cursor, Math.min(size, run.total - run.cursor))
  // Read once a batch, fresh and whole, so a copy already in the Lookup is found.
  invalidatePeople()
  invalidateOrganizations()
  await rebuildVisibleCoreView(viewer)
  const old = oldRecordsOf(await getCoreView())
  let done = 0
  let skipped = 0
  let processed = 0
  let error: string | undefined
  for (let i = 0; i < items.length && !error; i += CONCURRENCY) {
    const group = items.slice(i, i + CONCURRENCY)
    const outcomes = await Promise.all(group.map((item) => moveOne(run, item, links, old, actor, viewer, now)))
    const failed = outcomes.find((o): o is { error: string } => typeof o === "object")
    if (failed) {
      // The cursor stays at this group and none of it is counted: a rerun counts the records it did move (their mark
      // names this run) and retries the rest.
      error = failed.error
      break
    }
    done += outcomes.filter((o) => o === "moved").length
    skipped += outcomes.filter((o) => o === "skipped").length
    processed += group.length
  }
  const cursor = run.cursor + processed
  const finished = !error && cursor >= run.total
  const at = new Date().toISOString()
  const batchRecord: CleanupBatch = { at, by: actor, action: "move", done, skipped, ...(error ? { error } : {}) }
  const patch: Partial<CleanupRun> = {
    cursor,
    moved: run.moved + done,
    skipped: run.skipped + skipped,
    batches: [...run.batches, batchRecord],
    status: error ? "stopped" : finished ? "done" : "running",
    lease_until: "",
    ...(error ? { error } : { error: "" }),
    ...(finished ? { finished_at: at } : {}),
  }
  await runs().doc(runId).update(patch)
  return { run: { ...run, ...patch }, done, skipped, finished }
}

/** Undo the run's next batch: restore records still marked with this run's id. */
export async function undoCleanupBatch(runId: string, actor: string, viewer: Viewer, size = CLEANUP_BATCH): Promise<CleanupProgress> {
  const now = new Date().toISOString()
  const run = await claim(runId, ["running", "stopped", "done", "undoing"], "undoing", now)
  const marked: { kind: LookupKind; id: string }[] = []
  for (const [kind, collection] of [
    ["person", CRM_COLLECTIONS.PEOPLE],
    ["organization", CRM_COLLECTIONS.ORGANIZATIONS],
  ] as const) {
    if (marked.length >= size) break
    const snap = await getDb().collection(collection).where("archived.run_id", "==", runId).limit(size - marked.length).get()
    for (const d of snap.docs) marked.push({ kind, id: d.id })
  }
  let done = 0
  let skipped = 0
  let error: string | undefined
  for (let i = 0; i < marked.length && !error; i += CONCURRENCY) {
    const outcomes = await Promise.all(
      marked.slice(i, i + CONCURRENCY).map(async ({ kind, id }): Promise<Outcome> => {
        try {
          await restoreFromLookup(firestoreCoreStore, { kind, id, actor, viewer, via: "cleanup", run_id: runId })
          await runs().doc(runId).collection("moves").doc(`${kind}_${id}`).set({ restored_at: now, restored_by: actor }, { merge: true })
          return "moved"
        } catch (e) {
          if (e instanceof CoreRuleError && (e.code === "not_in_lookup" || e.code === "not_found" || e.code === "merged")) return "skipped"
          return { error: e instanceof Error ? e.message : "unknown error" }
        }
      }),
    )
    for (const o of outcomes) {
      if (typeof o === "object") error ??= o.error
      else if (o === "moved") done++
      else skipped++
    }
  }
  const finished = !error && marked.length < size
  const at = new Date().toISOString()
  const patch: Partial<CleanupRun> = {
    restored: run.restored + done,
    batches: [...run.batches, { at, by: actor, action: "undo", done, skipped, ...(error ? { error } : {}) }],
    status: finished ? "undone" : "undoing",
    lease_until: "",
    ...(error ? { error } : { error: "" }),
    ...(finished ? { undone_at: at } : {}),
  }
  await runs().doc(runId).update(patch)
  return { run: { ...run, ...patch }, done, skipped, finished }
}

/**
 * The scan's lists from a request body: addresses, domains and names, and the customer names, trimmed and lower-cased, at
 * most 20,000 of each. The reviewed ids are kept as sent: a record id is case-sensitive.
 */
export function scanLists(body: Record<string, unknown>): ScanLists {
  const list = (v: unknown) => (Array.isArray(v) ? Array.from(new Set(v.map(lower).filter(Boolean))).slice(0, 20_000) : [])
  const ids = (v: unknown) => (Array.isArray(v) ? Array.from(new Set(v.filter((x): x is string => typeof x === "string" && !!x.trim() && x.length <= 300))).slice(0, 20_000) : [])
  return { two_way_emails: list(body.two_way_emails), two_way_domains: list(body.two_way_domains), two_way_names: list(body.two_way_names), customer_names: list(body.customer_names), reviewed_ids: ids(body.reviewed_ids) }
}

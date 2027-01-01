import "server-only"
import type { Activity } from "@/types/core-model"
import { CRM_COLLECTIONS } from "@/types/crm-types"
import { getDb, getNamedDb, NAMED_DATABASES } from "@/lib/firebase-admin"
import { invalidateActivities, listActivities } from "@/lib/firestore-activities"
import { invalidateAffiliations, listAffiliations } from "@/lib/firestore-affiliations"
import { getClients, LEGACY_TASK_COLLECTIONS } from "@/lib/firestore-crm"
import { getLeads } from "@/lib/firestore-leads"
import { invalidateOrganizations, listOrganizations } from "@/lib/firestore-organizations"
import { invalidatePeople, listPeople } from "@/lib/firestore-people"
import { PM_COLLECTIONS } from "@/lib/firestore-project-management"
import { freshCoreView } from "./cleanup-server"
import { firestoreCoreStore } from "./firestore-store"
import { safeDocId, toIsoString } from "./firestore-util"
import {
  cleanupPartHash,
  cleanupPartHoldsText,
  isPhonePerson,
  planUnwind,
  planUnwindTrim,
  summarize,
  withoutCleanupText,
  type ReferenceKind,
  type UnwindCounts,
  type UnwindInput,
  type UnwindPlan,
  type UnwindUnit,
} from "./phone-contacts-unwind"
import { CONTACTS_LOCK, withContactsLock } from "./phone-contacts-lock"
import { invalidateCoreView } from "./read"
import { CoreRuleError } from "./service"

/**
 * The phone's contacts, out of the CRM for good (TSK-217; ./phone-contacts-unwind.ts decides). Behind
 * app/api/admin/core/phone-contacts-unwind, founder only.
 *
 * `previewUnwind` reads and counts. `runUnwindBatch` deletes, and only under a fingerprint:
 *   - the first batch plans again from a fresh read and refuses (409) unless the fingerprint is the same. It then stores
 *     the approved steps under crm_meta/phone_contacts_unwind/runs/<fingerprint>, so a later batch can only do those;
 *   - a later batch does the next of them, for a day after the first. Each step must still be what a fresh plan would do,
 *     and its transaction refuses a record changed since the approval, or one with anything on it the dry run did not
 *     count. Such a record is left whole and counted; the next dry run shows it;
 *   - a batch that stops anywhere is safe to send again: a step already done is recognised, not repeated.
 * The sync itself is gone from the code. Its lock (./phone-contacts-lock.ts) is held throughout, so two batches never run
 * together, and whatever records it left go with the rest, its token first.
 */

const META = "crm_meta"
const RUNS_DOC = "phone_contacts_unwind"
const SYNC_DOCS = "google_contacts_"
const SYNC_CONNECTION = "google_contacts_connection"
const SYNC_PENDING = "google_contacts_pending"
/** The log of the retired write-back to the phone: a record nothing reads. */
const SYNC_WRITES = "crm_google_contact_writes"

/** Steps a request takes at most, and the time it takes them in: under the lock's five minutes and the route's own limit. */
export const UNWIND_BATCH = 200
const BUDGET_MS = 180_000
const CONCURRENCY = 5
/** A Firestore transaction takes 500 writes. */
const MAX_WRITES = 450
const RUN_TTL_MS = 24 * 60 * 60 * 1000

const meta = () => getDb().collection(META)
const runsRef = () => meta().doc(RUNS_DOC).collection("runs")
const pendingStates = () => meta().doc(SYNC_PENDING).collection("states")

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Every collection whose documents may name a person or a company from outside their own record. */
const REFERENCES: { kind: ReferenceKind; collections: readonly string[] }[] = [
  { kind: "tasks", collections: ["crm_tasks", ...LEGACY_TASK_COLLECTIONS] },
  {
    kind: "deals",
    collections: [
      CRM_COLLECTIONS.CLIENT_RECORDS,
      CRM_COLLECTIONS.OPPORTUNITIES,
      CRM_COLLECTIONS.LEADS,
      CRM_COLLECTIONS.CLOSED_LOST_LEADS,
      CRM_COLLECTIONS.CLOSED_WON_LEADS,
      CRM_COLLECTIONS.ARCHIVED_LEADS,
    ],
  },
  { kind: "projects", collections: [CRM_COLLECTIONS.PM_RECORDS, PM_COLLECTIONS.PM_EVENTS, PM_COLLECTIONS.PM_VENDORS, PM_COLLECTIONS.PM_SPEAKERS] },
  { kind: "decisions", collections: [CRM_COLLECTIONS.DECISIONS] },
  { kind: "send_approvals", collections: [CRM_COLLECTIONS.SEND_APPROVALS] },
  { kind: "messages", collections: [CRM_COLLECTIONS.MESSAGE_RECIPIENTS] },
]

const text = (v: unknown): string => (typeof v === "string" ? v : "")
const optional = (v: unknown): string | undefined => text(v) || undefined

const cleanupRuns = () => getDb().collection(CRM_COLLECTIONS.CLEANUP_RUNS)
const itemsIn = (data: FirebaseFirestore.DocumentData | undefined) => (Array.isArray(data?.items) ? data.items : []) as Record<string, unknown>[]

/** The parts of every Cleanup plan that still hold text, with a hash each. */
async function cleanupParts(): Promise<UnwindInput["cleanup_parts"]> {
  const all = await Promise.all((await cleanupRuns().get()).docs.map(async (run) => ({ run: run.id, parts: (await run.ref.collection("items").get()).docs })))
  return all.flatMap(({ run, parts }) =>
    parts.filter((d) => cleanupPartHoldsText(itemsIn(d.data()))).map((d) => ({ id: `${run}/${d.id}`, hash: cleanupPartHash(itemsIn(d.data())) })),
  )
}

async function docsOf(collection: string): Promise<{ id: string; data: FirebaseFirestore.DocumentData }[]> {
  return (await getDb().collection(collection).get()).docs.map((d) => ({ id: d.id, data: d.data() }))
}

/** Everything the plan needs, read now. A read that fails stops it: a list left out would free a record it holds. */
async function readAll(): Promise<UnwindInput> {
  // The old lists first, each read so that a failure throws: the view below reads an unreadable one as empty.
  await Promise.all([
    getLeads({ fresh: true }),
    getClients({ fresh: true, strict: true }),
    getNamedDb(NAMED_DATABASES.AIMSATX).collection("contact_submissions").get(),
  ])
  invalidateActivities()
  const view = await freshCoreView()
  if (view.warnings.some((w) => !/^(ICP cohorts|Contact form states)/.test(w))) {
    throw new CoreRuleError("Part of the CRM could not be read, so nothing was planned or changed. Try again in a minute.", 502, "unreadable")
  }
  const [people, organizations, affiliations, activities] = await Promise.all([listPeople(), listOrganizations(), listAffiliations(), listActivities()])
  const [triage, merges, emailClaims, domainClaims, arrivals, writes, cleanup, references] = await Promise.all([
    docsOf(CRM_COLLECTIONS.ACTIVITY_TRIAGE),
    docsOf(CRM_COLLECTIONS.MERGES),
    docsOf(CRM_COLLECTIONS.PERSON_EMAILS),
    docsOf(CRM_COLLECTIONS.ORG_DOMAINS),
    docsOf(CRM_COLLECTIONS.GOOGLE_CONTACT_ARRIVALS),
    docsOf(SYNC_WRITES),
    cleanupParts(),
    Promise.all(REFERENCES.flatMap(({ kind, collections }) => collections.map(async (c) => (await docsOf(c)).map(({ data }) => ({ kind, data }))))),
  ])
  return {
    people,
    organizations,
    affiliations,
    activities,
    triage: triage.map(({ id, data }) => ({ id, activity_id: text(data.activity_id) || id, person_id: optional(data.person_id), lead_id: optional(data.lead_id) })),
    merges: merges.map(({ id, data }) => ({ id, kept_id: text(data.kept_id), absorbed_id: text(data.absorbed_id) })),
    email_claims: emailClaims.map(({ id, data }) => ({ id, person_id: text(data.person_id) })),
    domain_claims: domainClaims.map(({ id, data }) => ({ id, organization_id: text(data.organization_id) })),
    // In the assembled view a stored record carries the refs of every old one it is shown in place of.
    old_list_ids: new Set([...view.people, ...view.organizations].filter((r) => !r.read_only && r.legacy_refs.length).map((r) => r.id)),
    references: references.flat(),
    arrivals: arrivals.map((d) => d.id),
    writes: writes.map((d) => d.id),
    shown_business: new Set(view.organizations.filter((o) => o.visibility === "business").map((o) => o.id)),
    cleanup_parts: cleanup,
  }
}

const syncMeta = async () => (await meta().get()).docs.filter((d) => d.id.startsWith(SYNC_DOCS) && d.id !== CONTACTS_LOCK)

/** The Cleanup's runs and what they hold, for the dry run. */
async function countCleanupRuns() {
  const out = { runs: 0, by_status: {} as Record<string, number>, item_documents: 0, items: 0, items_with_phone_note_text: 0, items_with_contact_details: 0, moves: 0 }
  const runs = await getDb().collection(CRM_COLLECTIONS.CLEANUP_RUNS).get()
  for (const run of runs.docs) {
    out.runs++
    const status = text(run.data().status) || "unknown"
    out.by_status[status] = (out.by_status[status] ?? 0) + 1
    const [chunks, moves] = await Promise.all([run.ref.collection("items").get(), run.ref.collection("moves").get()])
    out.item_documents += chunks.size
    out.moves += moves.size
    for (const c of chunks.docs) {
      const items = (Array.isArray(c.data().items) ? c.data().items : []) as Record<string, unknown>[]
      out.items += items.length
      out.items_with_phone_note_text += items.filter((i) => text(i.note)).length
      out.items_with_contact_details += items.filter((i) => text(i.email) || text(i.name)).length
    }
  }
  return out
}

// ── The dry run ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface UnwindPreview extends UnwindCounts {
  fingerprint: string
  /** Steps the run would take; a request takes at most `batch_size`. */
  steps: number
  batch_size: number
  sync_records: { connected: boolean; arrivals: number; writes: number; meta_documents: number; pending_states: number }
  cleanup_runs: Awaited<ReturnType<typeof countCleanupRuns>>
  /** A run started in the last day and not finished: send its fingerprint to go on. */
  unfinished_runs: { fingerprint: string; started_at: string; processed: number; total: number }[]
}

/** What the run would do now: counts and a fingerprint. Writes nothing. */
export async function previewUnwind(): Promise<UnwindPreview> {
  const input = await readAll()
  const plan = planUnwind(input)
  const [docs, pending, cleanup, runs] = await Promise.all([syncMeta(), pendingStates().get(), countCleanupRuns(), runsRef().where("status", "==", "running").get()])
  return {
    fingerprint: plan.fingerprint,
    steps: plan.units.length,
    batch_size: UNWIND_BATCH,
    ...summarize(input, plan),
    sync_records: {
      connected: docs.some((d) => d.id === SYNC_CONNECTION),
      arrivals: input.arrivals.length,
      writes: input.writes.length,
      meta_documents: docs.length,
      pending_states: pending.size,
    },
    cleanup_runs: cleanup,
    unfinished_runs: runs.docs
      .map((d) => ({ id: d.id, run: d.data() as StoredRun }))
      .filter(({ run }) => isLive(run, Date.now()))
      .map(({ id, run }) => ({ fingerprint: id, started_at: run.started_at, processed: run.cursor, total: run.total })),
  }
}

// ── The run ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What a step came to. `changed`: a record was edited, or something was added to it, since the approval. `no_longer_planned`:
 * a fresh plan holds or keeps it now. Both leave it whole. `failed`: the write was refused; the next dry run shows it.
 */
type Outcome = "done" | "changed" | "no_longer_planned" | "failed"
type Totals = Record<Outcome, number>
const none = (): Totals => ({ done: 0, changed: 0, no_longer_planned: 0, failed: 0 })
const plus = (a: Totals, b: Totals): Totals => ({ done: a.done + b.done, changed: a.changed + b.changed, no_longer_planned: a.no_longer_planned + b.no_longer_planned, failed: a.failed + b.failed })

interface StoredRun {
  status: "running" | "done"
  started_at: string
  started_by: string
  finished_at?: string
  total: number
  chunks: number
  cursor: number
  totals: Totals
  sync_records_deleted: number
}

export interface UnwindProgress {
  fingerprint: string
  finished: boolean
  processed: number
  total: number
  batch: Totals
  totals: Totals
  sync_records_deleted: number
}

const isLive = (run: StoredRun, nowMs: number) => run.status === "running" && nowMs - Date.parse(run.started_at) < RUN_TTL_MS

/** The body: { fingerprint }, as the dry run gave it, and nothing else. */
export function unwindRequest(body: Record<string, unknown>): string {
  const { fingerprint, ...rest } = body
  if (Object.keys(rest).length || typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new CoreRuleError("Send { fingerprint } from the dry run you approved. Nothing was changed.", 400, "bad_request")
  }
  return fingerprint
}

/** Steps packed into documents well under Firestore's 1 MiB. */
function chunksOf(units: UnwindUnit[]): UnwindUnit[][] {
  const out: UnwindUnit[][] = []
  let size = Infinity
  for (const u of units) {
    const bytes = JSON.stringify(u).length * 2
    if (size + bytes > 600_000) {
      out.push([])
      size = 0
    }
    out[out.length - 1].push(u)
    size += bytes
  }
  return out
}

const chunkRef = (fingerprint: string, i: number) => runsRef().doc(fingerprint).collection("steps").doc(String(i).padStart(4, "0"))

async function startRun(plan: UnwindPlan, actor: string): Promise<StoredRun> {
  const chunks = chunksOf(plan.units)
  // The steps first, the run last: a run only exists once all its steps do.
  for (let i = 0; i < chunks.length; i++) await chunkRef(plan.fingerprint, i).set({ steps: chunks[i] })
  const run: StoredRun = {
    status: "running",
    started_at: new Date().toISOString(),
    started_by: actor,
    total: plan.units.length,
    chunks: chunks.length,
    cursor: 0,
    totals: none(),
    sync_records_deleted: 0,
  }
  await runsRef().doc(plan.fingerprint).set({ ...run })
  return run
}

async function stepsOf(fingerprint: string, run: StoredRun): Promise<UnwindUnit[]> {
  const out: UnwindUnit[] = []
  for (let i = 0; i < run.chunks; i++) out.push(...((((await chunkRef(fingerprint, i).get()).data()?.steps as UnwindUnit[] | undefined) ?? [])))
  if (out.length !== run.total) throw new CoreRuleError("The approved steps could not be read. Nothing more was changed.", 502, "unreadable")
  return out
}

type Ref = FirebaseFirestore.DocumentReference

/**
 * Delete one company, or one merge group of people, with everything on them, in one transaction. Returns `more` when
 * their history alone is too long for it: part of the history went, and the record is still there for the next call.
 */
async function deleteRecords(unit: UnwindUnit): Promise<Outcome | "more"> {
  const db = getDb()
  const company = unit.kind === "company"
  const own = db.collection(company ? CRM_COLLECTIONS.ORGANIZATIONS : CRM_COLLECTIONS.PEOPLE)
  const key = company ? "organization_id" : "person_id"
  const claims = db.collection(company ? CRM_COLLECTIONS.ORG_DOMAINS : CRM_COLLECTIONS.PERSON_EMAILS)
  const links = db.collection(CRM_COLLECTIONS.AFFILIATIONS)
  const history = db.collection(CRM_COLLECTIONS.ACTIVITIES)
  const triage = db.collection(CRM_COLLECTIONS.ACTIVITY_TRIAGE)
  const merges = db.collection(CRM_COLLECTIONS.MERGES)
  const approved = new Set(unit.deps)
  return db.runTransaction(async (tx): Promise<Outcome | "more"> => {
    const snaps = await tx.getAll(...unit.records.map((r) => own.doc(r.id)))
    // All of a group goes in one transaction, so all gone is this step already done.
    if (snaps.every((s) => !s.exists)) return "done"
    if (snaps.some((s, i) => !s.exists || toIsoString(s.data()?.updated_at) !== unit.records[i].at)) return "changed"

    const entries: Ref[][] = []
    const rest: Ref[] = []
    const last: Ref[] = []
    const unlink: Ref[] = []
    let unapproved = false
    const take = (into: Ref[], kind: string, docs: { id: string; ref: Ref }[]) => {
      for (const d of docs) {
        if (!approved.has(`${kind}:${d.id}`)) unapproved = true
        else if (!into.some((r) => r.path === d.ref.path)) into.push(d.ref)
      }
    }
    for (const { id } of unit.records) {
      const [held, linked, theirs, decided, kept, absorbed] = await Promise.all([
        tx.get(claims.where(key, "==", id)),
        tx.get(links.where(key, "==", id)),
        tx.get(history.where(key, "==", id)),
        // A company is named on no triage record.
        company ? null : tx.get(triage.where("person_id", "==", id)),
        tx.get(merges.where("kept_id", "==", id)),
        tx.get(merges.where("absorbed_id", "==", id)),
      ])
      take(last, company ? "domain_claim" : "email_claim", held.docs)
      take(rest, "affiliation", linked.docs)
      take(rest, "merge", [...kept.docs, ...absorbed.docs])
      const mine = theirs.docs.filter((d) => !company || !d.data().person_id)
      take(unlink, "unlink", theirs.docs.filter((d) => !mine.includes(d)))
      const decisions = mine.length ? await tx.getAll(...mine.map((d) => triage.doc(safeDocId(d.id)))) : []
      mine.forEach((d, i) => {
        const entry: Ref[] = []
        take(entry, "activity", [d])
        if (decisions[i].exists) take(entry, "triage", [decisions[i]])
        entries.push(entry)
      })
      const withEntry = new Set(entries.flat().map((r) => r.path))
      take(rest, "triage", (decided?.docs ?? []).filter((d) => !withEntry.has(d.ref.path)))
    }
    if (unapproved) return "changed"

    const everything = [...entries.flat(), ...rest]
    if (everything.length + unlink.length + last.length + unit.records.length > MAX_WRITES) {
      // An entry goes with its triage record: alone, it would be back in the inbox.
      const some: Ref[] = []
      for (const e of [...entries, ...rest.map((r) => [r])]) if (some.length + e.length <= MAX_WRITES) some.push(...e)
      if (some.length) for (const r of some) tx.delete(r)
      else for (const r of unlink.slice(0, MAX_WRITES)) tx.update(r, { organization_id: null })
      return "more"
    }
    for (const r of everything) tx.delete(r)
    for (const r of unlink) tx.update(r, { organization_id: null })
    // The claims and the record together: an address is never free while its person is stored, nor held once they are not.
    for (const r of last) tx.delete(r)
    for (const s of snaps) tx.delete(s.ref)
    return "done"
  })
}

async function trimRecord(unit: UnwindUnit, actor: string): Promise<Outcome> {
  const [{ id, at }] = unit.records
  let outcome: Outcome = "done"
  await firestoreCoreStore.trimPersonAtomically(id, (person, activities: Activity[]) => {
    outcome = "changed"
    if (!person || !isPhonePerson(person)) return null
    const plan = planUnwindTrim(person, activities, { actor, at: new Date().toISOString() })
    if (plan && person.updated_at !== at) return null
    outcome = "done"
    return plan
  })
  return outcome
}

/** Set a company's stored mark to the business one it is already shown with. */
async function openCompany(unit: UnwindUnit): Promise<Outcome> {
  const [{ id, at }] = unit.records
  const ref = getDb().collection(CRM_COLLECTIONS.ORGANIZATIONS).doc(id)
  return getDb().runTransaction(async (tx): Promise<Outcome> => {
    const now = (await tx.get(ref)).data()
    if (now && now.visibility === "business") return "done"
    if (!now || toIsoString(now.updated_at) !== at) return "changed"
    tx.update(ref, { visibility: "business", updated_at: new Date().toISOString() })
    return "done"
  })
}

/** Erase the text one part of a Cleanup plan holds, and close its run in the same write: nothing can go on from it, or undo it. */
async function erasePart(unit: UnwindUnit): Promise<Outcome> {
  const [{ id, at }] = unit.records
  const [runId, part] = id.split("/")
  const ref = cleanupRuns().doc(runId)
  const partRef = ref.collection("items").doc(part)
  return getDb().runTransaction(async (tx): Promise<Outcome> => {
    const [run, held] = await tx.getAll(ref, partRef)
    const items = itemsIn(held.data())
    if (run.exists && run.data()?.closed_at && !cleanupPartHoldsText(items)) return "done"
    const now = new Date().toISOString()
    // A batch of that run is at work, or the part is not the one counted.
    if (!run.exists || text(run.data()?.lease_until) > now || cleanupPartHash(items) !== at) return "changed"
    tx.update(partRef, { items: withoutCleanupText(items) })
    if (!run.data()?.closed_at) tx.update(ref, { closed_at: now })
    return "done"
  })
}

/** Whether a plan made now would still do this step. One already done has no record, or nothing left to trim. */
function stillPlanned(unit: UnwindUnit, now: UnwindPlan): boolean {
  // Judged in its own transaction, by its hash.
  if (unit.kind === "erase") return true
  if (unit.kind === "open") return unit.records.every(({ id }) => (now.companies.get(id)?.action ?? "open") === "open")
  if (unit.kind === "company") return unit.records.every(({ id }) => (now.companies.get(id)?.action ?? "delete") === "delete")
  const wanted = unit.kind === "trim" ? ["trim", "keep"] : ["delete"]
  return unit.records.every(({ id }) => wanted.includes(now.people.get(id)?.action ?? wanted[0]))
}

async function doStep(unit: UnwindUnit, now: UnwindPlan, actor: string): Promise<Outcome> {
  if (!stillPlanned(unit, now)) return "no_longer_planned"
  try {
    if (unit.kind === "trim") return await trimRecord(unit, actor)
    if (unit.kind === "open") return await openCompany(unit)
    if (unit.kind === "erase") return await erasePart(unit)
    let outcome = await deleteRecords(unit)
    while (outcome === "more") outcome = await deleteRecords(unit)
    return outcome
  } catch (err) {
    // The kind of step and of error only: a message could name the record.
    console.error(`[phone-contacts-unwind] a ${unit.kind} step failed: ${err instanceof Error ? err.name : "error"}`)
    return "failed"
  }
}

async function deleteAll(refs: { ref: Ref }[]): Promise<number> {
  for (let i = 0; i < refs.length; i += MAX_WRITES) {
    const some = refs.slice(i, i + MAX_WRITES)
    await getDb().runTransaction(async (tx) => {
      for (const d of some) tx.delete(d.ref)
    })
  }
  return refs.length
}

/** Do the next batch of the run approved under `fingerprint`, starting it if this is the first. */
export async function runUnwindBatch(
  fingerprint: string,
  actor: string,
  { size = UNWIND_BATCH, budgetMs = BUDGET_MS }: { size?: number; budgetMs?: number } = {},
): Promise<UnwindProgress> {
  const startedMs = Date.now()
  const ref = runsRef().doc(fingerprint)
  const progress = (run: StoredRun, batch: Totals): UnwindProgress => ({
    fingerprint,
    finished: run.status === "done",
    processed: run.cursor,
    total: run.total,
    batch,
    totals: run.totals,
    sync_records_deleted: run.sync_records_deleted,
  })
  const out = await withContactsLock(async () => {
    const stored = (await ref.get()).data() as StoredRun | undefined
    if (stored?.status === "done") return progress(stored, none())
    const now = planUnwind(await readAll())
    let run = stored && isLive(stored, startedMs) ? stored : null
    if (!run) {
      if (now.fingerprint !== fingerprint) {
        throw new CoreRuleError("The contacts have changed since that dry run, or it is over a day old. Nothing was changed; run it again and approve the new one.", 409, "fingerprint_mismatch")
      }
      run = await startRun(now, actor)
    }
    const steps = (await stepsOf(fingerprint, run)).slice(run.cursor, run.cursor + size)

    // The sync's token before any contact: a deployment from before the sync was taken out could still use it.
    let synced = await deleteAll([...(await syncMeta()).filter((d) => d.id === SYNC_CONNECTION), ...(await pendingStates().get()).docs])

    const batch = none()
    let processed = 0
    while (processed < steps.length && Date.now() - startedMs < budgetMs) {
      // One kind at a time: a company's step is judged by the people linked to it, so it is over before theirs begin.
      const some = steps.slice(processed, processed + CONCURRENCY).filter((u) => u.kind === steps[processed].kind)
      for (const o of await Promise.all(some.map((u) => doStep(u, now, actor)))) batch[o]++
      processed += some.length
    }
    const next: StoredRun = { ...run, cursor: run.cursor + processed, totals: plus(run.totals, batch) }
    if (next.cursor >= next.total) {
      for (const c of [CRM_COLLECTIONS.GOOGLE_CONTACT_ARRIVALS, SYNC_WRITES]) synced += await deleteAll((await getDb().collection(c).get()).docs)
      synced += await deleteAll(await syncMeta())
      next.status = "done"
      next.finished_at = new Date().toISOString()
    }
    next.sync_records_deleted += synced
    await ref.set({ ...next })
    // The ids it worked from go too, once the run is marked done. The run keeps its counts.
    if (next.status === "done") await deleteAll((await ref.collection("steps").get()).docs)
    return progress(next, batch)
  }).finally(() => {
    invalidatePeople()
    invalidateOrganizations()
    invalidateAffiliations()
    invalidateActivities()
    invalidateCoreView()
  })
  if (out === "busy") throw new CoreRuleError("Another batch is running. Nothing was changed; try again in a few minutes.", 409, "busy")
  return out
}

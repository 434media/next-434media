import { getDb } from "./firebase-admin"
import { CRM_COLLECTIONS } from "../types/crm-types"
import type { Activity, CoreRole, CoreSource, LegacyRef, LifecycleStage, LookupMark, Person } from "../types/core-model"
import { CORE_ROLES, CORE_SOURCES, LIFECYCLE_STAGES } from "../types/core-model"
import { normalizeConsent } from "./core-model/consent"
import { normalizeRelationship, normalizeVisibility } from "./core-model/visibility"
import { stageMoveRefusal } from "./core-model/lifecycle"
import { normalizeAddressBook } from "./core-model/address-book"
import { normalizeEmail } from "./core-model/identity"
import { normalizeArchivedMark, normalizeRestoredBy } from "./core-model/lookup-mark"
import { CoreRuleError, DuplicateError, lookupMarkRefusal, restoredByPatch, type LookupMarkOptions, type NewPerson, type PersonMergePlan, type PersonTrimPlan } from "./core-model/service"
import { asStringArray, emailClaimId, stripUndefined, toIsoString } from "./core-model/firestore-util"
import { activityFromDoc, invalidateActivities } from "./firestore-activities"

// People (the core model). One Person per email: each address is claimed in `crm_person_emails` inside the same
// transaction that writes the Person, so two arrivals can never make two People for one email.

const COLLECTION = CRM_COLLECTIONS.PEOPLE
const EMAILS = CRM_COLLECTIONS.PERSON_EMAILS

const CACHE_TTL = 30 * 1000
let listCache: { data: Person[]; ts: number } | null = null

export function invalidatePeople(): void {
  listCache = null
}

function normalize(id: string, raw: FirebaseFirestore.DocumentData): Person {
  const source = (CORE_SOURCES.includes(raw.source) ? raw.source : "manual") as CoreSource
  const created = toIsoString(raw.created_at)
  return {
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    emails: asStringArray(raw.emails).map(normalizeEmail).filter(Boolean),
    phones: asStringArray(raw.phones),
    title: typeof raw.title === "string" && raw.title ? raw.title : undefined,
    lifecycle_stage: (LIFECYCLE_STAGES.includes(raw.lifecycle_stage) ? raw.lifecycle_stage : "contact") as LifecycleStage,
    roles: asStringArray(raw.roles).filter((r): r is CoreRole => CORE_ROLES.includes(r as CoreRole)),
    consent: normalizeConsent(raw.consent, source, created),
    source,
    country: typeof raw.country === "string" && raw.country ? raw.country : undefined,
    location: typeof raw.location === "string" && raw.location ? raw.location : undefined,
    // A personal record is private whatever the stored visibility says (fails safe).
    relationship: normalizeRelationship(raw.relationship),
    visibility: normalizeRelationship(raw.relationship) === "personal" ? "private" : normalizeVisibility(raw.visibility),
    address_book: raw.address_book && typeof raw.address_book === "object" ? normalizeAddressBook(raw.address_book) : undefined,
    address_book_edited_at: toIsoString(raw.address_book_edited_at) || undefined,
    google: normalizeGoogle(raw.google),
    notes: typeof raw.notes === "string" && raw.notes ? raw.notes : undefined,
    added_by: typeof raw.added_by === "string" && raw.added_by ? raw.added_by : undefined,
    legacy_refs: Array.isArray(raw.legacy_refs) ? (raw.legacy_refs as LegacyRef[]) : [],
    supersedes: Array.isArray(raw.supersedes) ? asStringArray(raw.supersedes) : undefined,
    saved_by_run: typeof raw.saved_by_run === "string" && raw.saved_by_run ? raw.saved_by_run : undefined,
    merged_into: typeof raw.merged_into === "string" && raw.merged_into ? raw.merged_into : undefined,
    // The Lookup mark (TSK-117). An unreadable one reads as none: a half-written mark never hides a record.
    archived: normalizeArchivedMark(raw.archived),
    restored_by_run: normalizeRestoredBy(raw.restored_by_run),
    created_at: created,
    updated_at: toIsoString(raw.updated_at),
  }
}

function normalizeGoogle(raw: unknown): Person["google"] {
  if (!raw || typeof raw !== "object") return undefined
  const g = raw as Record<string, unknown>
  if (typeof g.resource_name !== "string" || !g.resource_name) return undefined
  return {
    resource_name: g.resource_name,
    etag: typeof g.etag === "string" ? g.etag : "",
    contact_source:
      g.contact_source && typeof g.contact_source === "object" && typeof (g.contact_source as { id?: unknown }).id === "string"
        ? { id: String((g.contact_source as { id: string }).id), etag: String((g.contact_source as { etag?: string }).etag ?? "") }
        : undefined,
    update_time: toIsoString(g.update_time) || undefined,
    snapshot: normalizeAddressBook(g.snapshot),
    synced_at: toIsoString(g.synced_at),
    deleted_at: toIsoString(g.deleted_at) || undefined,
  }
}

/** The stored Person linked to this Google contact, if any. */
export async function findPersonByResourceName(resourceName: string): Promise<Person | null> {
  if (!resourceName) return null
  const snap = await getDb().collection(COLLECTION).where("google.resource_name", "==", resourceName).limit(1).get()
  return snap.empty ? null : normalize(snap.docs[0].id, snap.docs[0].data())
}

/** Every stored Person, including merged-away ones (the read layer resolves those). */
export async function listPeople(): Promise<Person[]> {
  if (listCache && Date.now() - listCache.ts < CACHE_TTL) return listCache.data
  const snap = await getDb().collection(COLLECTION).get()
  const data = snap.docs.map((d) => normalize(d.id, d.data()))
  listCache = { data, ts: Date.now() }
  return data
}

export async function getPerson(id: string): Promise<Person | null> {
  const doc = await getDb().collection(COLLECTION).doc(id).get()
  return doc.exists ? normalize(doc.id, doc.data() as FirebaseFirestore.DocumentData) : null
}

export async function findPersonByEmail(email: string): Promise<Person | null> {
  const key = normalizeEmail(email)
  if (!key) return null
  const claim = await getDb().collection(EMAILS).doc(emailClaimId(key)).get()
  const personId = claim.exists ? (claim.data()?.person_id as string | undefined) : undefined
  return personId ? getPerson(personId) : null
}

export async function createPerson(input: NewPerson): Promise<Person> {
  const db = getDb()
  const ref = db.collection(COLLECTION).doc()
  const now = new Date().toISOString()
  const emails = Array.from(new Set(input.emails.map(normalizeEmail).filter(Boolean)))
  await db.runTransaction(async (tx) => {
    const claims = emails.map((e) => db.collection(EMAILS).doc(emailClaimId(e)))
    const snaps = claims.length ? await tx.getAll(...claims) : []
    snaps.forEach((s, i) => {
      if (s.exists) throw new DuplicateError(`${emails[i]} already belongs to a person.`, s.data()?.person_id as string, "person")
    })
    tx.set(ref, stripUndefined({ ...input, emails, created_at: now, updated_at: now }))
    claims.forEach((c, i) => tx.set(c, { email: emails[i], person_id: ref.id, at: now }))
  })
  invalidatePeople()
  return (await getPerson(ref.id)) as Person
}

/**
 * Update fields on a Person. New emails are claimed in the same transaction (and refused if another Person holds
 * one); emails are never released here, so a removed address stays pointing at this Person.
 */
export async function updatePerson(id: string, patch: Partial<NewPerson>): Promise<Person> {
  const db = getDb()
  const ref = db.collection(COLLECTION).doc(id)
  const now = new Date().toISOString()
  await db.runTransaction(async (tx) => {
    const cur = await tx.get(ref)
    if (!cur.exists) throw new Error(`Person ${id} not found`)
    // A client never reverts: checked again here, inside the write, whatever path called it.
    const refusal = stageMoveRefusal(cur.data()?.lifecycle_stage, patch.lifecycle_stage)
    if (refusal) throw new CoreRuleError(refusal, 409)
    // A key present with no value clears the field (null reads back as absent).
    const update: Record<string, unknown> = { updated_at: now }
    for (const [k, v] of Object.entries(patch)) update[k] = v === undefined ? null : v
    if (patch.emails) {
      const emails = Array.from(new Set(patch.emails.map(normalizeEmail).filter(Boolean)))
      update.emails = emails
      const claims = emails.map((e) => db.collection(EMAILS).doc(emailClaimId(e)))
      const snaps = claims.length ? await tx.getAll(...claims) : []
      snaps.forEach((s, i) => {
        const holder = s.data()?.person_id as string | undefined
        if (s.exists && holder !== id) throw new DuplicateError(`${emails[i]} already belongs to a person.`, holder as string, "person")
        if (!s.exists) tx.set(claims[i], { email: emails[i], person_id: id, at: now })
      })
    }
    tx.update(ref, stripUndefined(update))
  })
  invalidatePeople()
  return (await getPerson(id)) as Person
}

/**
 * Set or clear a Person's Lookup mark (TSK-117), in one transaction on its own read (lookupMarkRefusal). Their email
 * claims, links and history are untouched, so the phone sync still finds them and a restore loses nothing.
 */
export async function setPersonLookupMark(id: string, mark: LookupMark | null, opts?: LookupMarkOptions): Promise<void> {
  const db = getDb()
  const ref = db.collection(COLLECTION).doc(id)
  const now = new Date().toISOString()
  await db.runTransaction(async (tx) => {
    const cur = await tx.get(ref)
    const current = cur.exists ? normalize(cur.id, cur.data() as FirebaseFirestore.DocumentData) : null
    lookupMarkRefusal(current, mark, opts)
    tx.update(ref, { archived: mark ? stripUndefined({ ...mark }) : null, ...restoredByPatch(current, mark, opts, now), updated_at: now })
  })
  invalidatePeople()
}

/** Point each email's claim at `personId`. Used only by an explicit, logged merge. */
export async function reassignPersonEmails(emails: string[], personId: string): Promise<void> {
  if (emails.length === 0) return
  const db = getDb()
  const batch = db.batch()
  const now = new Date().toISOString()
  for (const e of emails.map(normalizeEmail).filter(Boolean)) {
    batch.set(db.collection(EMAILS).doc(emailClaimId(e)), { email: e, person_id: personId, at: now })
  }
  await batch.commit()
  invalidatePeople()
}

/**
 * An explicit merge, in one transaction (M15): both People are read, `plan` decides on those reads (and may refuse),
 * then the kept Person's patch, the absorbed Person's `merged_into`, the moved email claims and the merge record are
 * written together. Two merges racing on the same People cannot both apply, and a failure leaves nothing half-done.
 */
export async function mergePeopleAtomically(
  keepId: string,
  absorbId: string,
  plan: (keep: Person | null, absorb: Person | null) => PersonMergePlan,
): Promise<Person> {
  const db = getDb()
  const keepRef = db.collection(COLLECTION).doc(keepId)
  const absorbRef = db.collection(COLLECTION).doc(absorbId)
  const mergeRef = db.collection(CRM_COLLECTIONS.MERGES).doc()
  const now = new Date().toISOString()
  await db.runTransaction(async (tx) => {
    const [keepSnap, absorbSnap] = await tx.getAll(keepRef, absorbRef)
    const keep = keepSnap.exists ? normalize(keepSnap.id, keepSnap.data() as FirebaseFirestore.DocumentData) : null
    const absorb = absorbSnap.exists ? normalize(absorbSnap.id, absorbSnap.data() as FirebaseFirestore.DocumentData) : null
    const decided = plan(keep, absorb)
    // A client never reverts: checked again here, inside the write.
    const refusal = stageMoveRefusal(keep?.lifecycle_stage, decided.keepPatch.lifecycle_stage)
    if (refusal) throw new CoreRuleError(refusal, 409)
    const update: Record<string, unknown> = { updated_at: now }
    for (const [k, v] of Object.entries(decided.keepPatch)) update[k] = v === undefined ? null : v
    if (decided.keepPatch.emails) update.emails = Array.from(new Set(decided.keepPatch.emails.map(normalizeEmail).filter(Boolean)))
    tx.update(keepRef, stripUndefined(update))
    tx.update(absorbRef, { merged_into: keepId, updated_at: now })
    for (const e of decided.moved.map(normalizeEmail).filter(Boolean)) {
      tx.set(db.collection(EMAILS).doc(emailClaimId(e)), { email: e, person_id: keepId, at: now })
    }
    tx.set(mergeRef, stripUndefined(decided.record))
  })
  invalidatePeople()
  return (await getPerson(keepId)) as Person
}

/**
 * Take the phone's personal details out of a Person and their history, in one transaction (the founder's rule of
 * 2026-12-28; lib/core-model/contact-trim.ts decides). The Person, merged-away or not, and every Activity recorded on them
 * are read, `plan` decides on those reads, then the Person's patch, the entries' redactions, and one triaged history entry
 * are written together: a failure leaves nothing half-done, and nothing is taken out without the entry that says so. This
 * is the only write in the CRM that changes a stored Activity.
 */
export async function trimPersonAtomically(
  id: string,
  plan: (person: Person | null, activities: Activity[]) => PersonTrimPlan | null,
): Promise<PersonTrimPlan | null> {
  const db = getDb()
  const ref = db.collection(COLLECTION).doc(id)
  const activities = db.collection(CRM_COLLECTIONS.ACTIVITIES)
  const now = new Date().toISOString()
  const written = await db.runTransaction(async (tx) => {
    const [cur, theirs] = await Promise.all([tx.get(ref), tx.get(activities.where("person_id", "==", id))])
    const person = cur.exists ? normalize(cur.id, cur.data() as FirebaseFirestore.DocumentData) : null
    const decided = plan(person, theirs.docs.map((d) => activityFromDoc(d.id, d.data())))
    if (!decided) return null
    const update: Record<string, unknown> = { updated_at: now }
    for (const [k, v] of Object.entries(decided.patch)) update[k] = v === undefined ? null : v
    if (Object.keys(decided.patch).length) tx.update(ref, stripUndefined(update))
    for (const a of decided.activities) tx.update(activities.doc(a.id), a.patch)
    // The entry is history, not an arrival: triaged in the same write, so it never reaches the inbox.
    const entry = activities.doc()
    tx.create(entry, stripUndefined({ ...decided.entry, created_at: now }))
    tx.create(db.collection(CRM_COLLECTIONS.ACTIVITY_TRIAGE).doc(entry.id), {
      activity_id: entry.id,
      decision: "save",
      by: decided.entry.created_by ?? "",
      at: decided.entry.occurred_at,
      person_id: id,
    })
    return decided
  })
  if (written) {
    invalidatePeople()
    invalidateActivities()
  }
  return written
}

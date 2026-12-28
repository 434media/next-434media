import { runtimePublishingEnabled, publishedAtOf, guardedContentUpdate, sendBackPlan, draftBatch, manifestHash, isExcludedPostId, MetaBlocked, type MetaManifest, type MetaBatch, type MetaStore, type MetaRecord, type MetaBrand } from "./owned-meta-publisher"
import { getDb, admin } from "./firebase-admin"
import { createHash } from "node:crypto"
import { normalizeAssigneeName } from "../components/crm/types"
import type {
  ClientRecord,
  Opportunity,
  PMRecord,
  BudgetView,
  MasterListItem,
  DailySummary,
  Task,
  Platform,
  SalesRep,
  BarbPieChart,
  PieSlice,
  PipelineColumn,
  OpportunityStage,
  Cohort,
  Builder,
  CohortTask,
  Painpoint,
  TaskComment,
} from "../types/crm-types"
import { CRM_COLLECTIONS } from "../types/crm-types"
import { assignRefIfMissing, createWithRef, firestoreRefStore, parseRef, type RefType } from "./record-refs"
import { numberOnUpdate } from "./record-refs-backfill"
import { convertLeadOnce, type ConvertOutcome } from "./lead-convert"
import { clientDeleteRefusal, type ClientDependents } from "./client-delete"
import { assigneeAddress, assigneeKey, dealCreatorStamp, withoutDealOwners } from "./deal-owners"
import { readTaskMigrationFlag } from "./task-migration-flag"
import { OWNER_MISSING, hasOwner, newTaskProblem } from "./task-rule"

// Re-export collection names
export { CRM_COLLECTIONS } from "../types/crm-types"

// ============================================
// SIMPLE IN-MEMORY CACHE (reduces Firestore reads)
// ============================================
interface CacheEntry<T> {
  data: T
  timestamp: number
}

const cache = new Map<string, CacheEntry<unknown>>()
const CACHE_TTL = 30 * 1000 // 30 seconds cache

function getCached<T>(key: string): T | null {
  const entry = cache.get(key)
  if (!entry) return null
  if (Date.now() - entry.timestamp > CACHE_TTL) {
    cache.delete(key)
    return null
  }
  return entry.data as T
}

function setCache<T>(key: string, data: T): void {
  cache.set(key, { data, timestamp: Date.now() })
}

// Invalidate cache for a specific collection
export function invalidateCache(collectionName?: string): void {
  if (collectionName) {
    // Delete all cache entries that match this collection
    for (const key of cache.keys()) {
      if (key.includes(collectionName)) {
        cache.delete(key)
      }
    }
  } else {
    cache.clear()
  }
}

// Helper to convert Firestore timestamps
function convertTimestamp(value: unknown): string {
  const Timestamp = admin.firestore.Timestamp
  if (value instanceof Timestamp) {
    return value.toDate().toISOString()
  }
  if (typeof value === "string") {
    return value
  }
  return new Date().toISOString()
}

// Helper to convert Firestore doc to typed object
function docToData<T>(doc: admin.firestore.DocumentSnapshot): T | null {
  const data = doc.data()
  if (!data) return null

  return {
    ...data,
    id: doc.id,
    created_at: convertTimestamp(data.created_at),
    updated_at: convertTimestamp(data.updated_at),
  } as T
}

// Generic get all documents from a collection (with caching).
// Pass { fresh: true } to skip the cache read (always hit Firestore) — used by
// the dashboard stat path, where up-to-date numbers matter more than the read
// saved. The fresh result still refreshes the cache for subsequent normal reads.
// Pass { strict: true } to throw when Firestore is over quota, for a caller that
// must tell "could not be read" from "nothing there"; without it that reads as [].
async function getAllFromCollection<T>(
  collectionName: string,
  options?: { fresh?: boolean; strict?: boolean }
): Promise<T[]> {
  // Check cache first (unless a fresh read was explicitly requested)
  const cacheKey = `collection:${collectionName}`
  if (!options?.fresh) {
    const cached = getCached<T[]>(cacheKey)
    if (cached) {
      console.log("[Firestore] Cache hit for collection:", collectionName)
      return cached
    }
  }

  try {
    const db = getDb()
    const snapshot = await db.collection(collectionName).get()
    const results = snapshot.docs
      .map((doc) => docToData<T>(doc))
      .filter((item): item is T => item !== null)
    
    // Cache the results
    setCache(cacheKey, results)
    console.log("[Firestore] Fetched", results.length, "docs from collection:", collectionName)
    
    return results
  } catch (error: unknown) {
    // Check for quota exceeded error - return empty array gracefully
    const errorCode = (error as { code?: number })?.code
    const errorDetails = (error as { details?: string })?.details
    if (!options?.strict && (errorCode === 8 || errorDetails?.includes('Quota exceeded'))) {
      console.warn("[Firestore] Quota exceeded for collection:", collectionName, "- returning empty array")
      return []
    }
    console.error("Error fetching from collection:", collectionName, error)
    throw new Error("Failed to fetch from collection: " + String(collectionName))
  }
}

// Generic get document by ID
async function getById<T>(
  collectionName: string,
  id: string
): Promise<T | null> {
  try {
    const db = getDb()
    const doc = await db.collection(collectionName).doc(id).get()
    return docToData<T>(doc)
  } catch (error) {
    console.error("Error fetching document:", id, "from collection:", collectionName, error)
    return null
  }
}

// Generic create document
async function createDocument<T>(
  collectionName: string,
  data: Omit<T, "id" | "created_at" | "updated_at">
): Promise<T> {
  try {
    const db = getDb()
    const FieldValue = admin.firestore.FieldValue
    const now = FieldValue.serverTimestamp()

    const docRef = await db.collection(collectionName).add({
      ...data,
      created_at: now,
      updated_at: now,
    })

    // Invalidate cache for this collection
    invalidateCache(collectionName)

    const doc = await docRef.get()
    const result = docToData<T>(doc)
    if (!result) throw new Error("Failed to retrieve created document")
    return result
  } catch (error) {
    console.error("Error creating document in collection:", collectionName, error)
    throw new Error("Failed to create in collection: " + String(collectionName))
  }
}

// Create a document and give it a short reference (TSK-/OPP-) in the same transaction (lib/record-refs.ts).
async function createDocumentWithRef<T>(
  collectionName: string,
  type: RefType,
  data: Omit<T, "id" | "created_at" | "updated_at">,
): Promise<T> {
  try {
    const db = getDb()
    const now = admin.firestore.FieldValue.serverTimestamp()
    const { id } = await createWithRef(firestoreRefStore(db), collectionName, type, { ...(data as Record<string, unknown>), created_at: now, updated_at: now }, { now })
    invalidateCache(collectionName)
    const result = docToData<T>(await db.collection(collectionName).doc(id).get())
    if (!result) throw new Error("Failed to retrieve created document")
    return result
  } catch (error) {
    console.error("Error creating document with a reference in collection:", collectionName, error)
    throw new Error("Failed to create in collection: " + String(collectionName))
  }
}

// Generic update document
async function updateDocument<T>(
  collectionName: string,
  id: string,
  updates: Partial<T>
): Promise<T> {
  try {
    const db = getDb()
    const FieldValue = admin.firestore.FieldValue
    const docRef = db.collection(collectionName).doc(id)

    // Remove undefined values and system fields
    // null values are converted to FieldValue.delete() to clear the field
    const cleanUpdates: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(updates)) {
      if (key === "id" || key === "created_at") {
        continue // Skip system fields
      }
      if (value === null) {
        // Explicitly delete the field when null is passed
        cleanUpdates[key] = FieldValue.delete()
      } else if (value !== undefined) {
        cleanUpdates[key] = value
      }
    }
    cleanUpdates.updated_at = FieldValue.serverTimestamp()

    await docRef.update(cleanUpdates)

    // Invalidate cache for this collection
    invalidateCache(collectionName)

    const doc = await docRef.get()
    const result = docToData<T>(doc)
    if (!result) throw new Error("Failed to retrieve updated document")
    return result
  } catch (error) {
    console.error("Error updating document:", id, "in collection:", collectionName, error)
    throw new Error("Failed to update in collection: " + String(collectionName))
  }
}

// Generic delete document
async function deleteDocument(
  collectionName: string,
  id: string
): Promise<void> {
  try {
    const db = getDb()
    await db.collection(collectionName).doc(id).delete()
    
    // Invalidate cache for this collection
    invalidateCache(collectionName)
  } catch (error) {
    console.error("Error deleting document:", id, "from collection:", collectionName, error)
    throw new Error("Failed to delete from collection: " + String(collectionName))
  }
}

// Generic batch write for migration
export async function batchWrite(
  collectionName: string,
  records: Record<string, unknown>[]
): Promise<number> {
  const db = getDb()
  const FieldValue = admin.firestore.FieldValue
  const now = FieldValue.serverTimestamp()
  
  let writtenCount = 0
  const BATCH_SIZE = 500 // Firestore limit

  for (let i = 0; i < records.length; i += BATCH_SIZE) {
    const batch = db.batch()
    const chunk = records.slice(i, i + BATCH_SIZE)

    for (const record of chunk) {
      const docRef = db.collection(collectionName).doc()
      batch.set(docRef, {
        ...record,
        created_at: now,
        updated_at: now,
      })
    }

    await batch.commit()
    writtenCount += chunk.length
  }

  return writtenCount
}

// ============================================
// CLIENT RECORDS OPERATIONS
// ============================================
const CLIENTS_COLLECTION = "crm_clients"

// Helper to normalize client data from Firestore (handles Airtable field name variations)
function normalizeClientData(rawData: Record<string, unknown>): ClientRecord {
  // Parse contacts array if it exists
  const rawContacts = rawData.contacts as Array<Record<string, unknown>> | undefined
  const contacts = rawContacts?.map(c => {
    // Handle migration: split name into first_name/last_name if only name exists
    let firstName = (c.first_name || "") as string
    let lastName = (c.last_name || "") as string
    const legacyName = (c.name || "") as string
    
    // If we have a legacy name but no first_name/last_name, split it
    if (legacyName && !firstName && !lastName) {
      const nameParts = legacyName.trim().split(/\s+/)
      firstName = nameParts[0] || ""
      lastName = nameParts.slice(1).join(" ") || ""
    }
    
    return {
      id: (c.id || `contact_${Date.now()}`) as string,
      first_name: firstName,
      last_name: lastName,
      email: (c.email || "") as string,
      phone: (c.phone || "") as string,
      role: (c.role || "") as string,
      is_primary: (c.is_primary || false) as boolean,
      address: (c.address || "") as string,
      city: (c.city || "") as string,
      state: (c.state || "") as string,
      zipcode: (c.zipcode || "") as string,
      date_of_birth: (c.date_of_birth || "") as string,
    }
  })

  // Build full name from first_name + last_name if available
  const firstName = (rawData.first_name || rawData.firstName || rawData["First Name"] || "") as string
  const lastName = (rawData.last_name || rawData.lastName || rawData["Last Name"] || "") as string
  const fullName = firstName && lastName 
    ? `${firstName} ${lastName}`.trim() 
    : (rawData.name || rawData.client_name || rawData.Name || rawData["Client Name"] || "") as string

  // Extract email from email_id or unique_contact_key if needed
  let email = (rawData.email || rawData.email_id || rawData.Email || rawData["Email Address"] || "") as string
  if (!email && rawData.unique_contact_key) {
    const keyParts = (rawData.unique_contact_key as string).split("-")
    if (keyParts.length > 1 && keyParts[keyParts.length - 1].includes("@")) {
      email = keyParts[keyParts.length - 1]
    }
  }

  return {
    id: rawData.id as string,
    // Basic Info - handle both standard and Airtable field names
    name: fullName,
    company_name: (rawData.company_name || rawData.company || rawData.Company || rawData["Company Name"] || "") as string,
    department: (rawData.department || rawData.Department || "") as string,  // For large clients with multiple departments
    title: (rawData.title || "") as string,  // Opportunity title
    email,
    phone: (rawData.phone || rawData.phone_number || rawData.Phone || rawData["Phone Number"] || "") as string,
    // Multiple contacts
    contacts,
    // Business Details
    industry: (rawData.industry || rawData.Industry || "") as string,
    website: (rawData.website || rawData.Website || "") as string,
    address: (rawData.address || rawData.Address || "") as string,
    city: (rawData.city || rawData.City || "") as string,
    state: (rawData.state || rawData.State || "") as string,
    zip_code: (rawData.zip_code || rawData.zip || rawData["Zip Code"] || "") as string,
    // Relationship
    status: (rawData.status || rawData.Status || "prospect") as ClientRecord["status"],
    lead_source: (rawData.lead_source || rawData.source || rawData["Lead Source"] || "") as string,
    assigned_to: normalizeAssigneeName((rawData.assigned_to || rawData.sales_poc || rawData.sales_rep || rawData["Assigned To"] || rawData["Sales Rep"] || rawData["Sales POC"] || "") as string),
    // Contact title/role (for legacy single-contact data)
    // Engagement
    last_contact_date: (rawData.last_contact_date || rawData.last_contact || rawData["Last Contact"] || "") as string,
    next_followup_date: (rawData.next_followup_date || rawData.next_followup || rawData["Next Followup"] || "") as string,
    notes: (rawData.notes || rawData.client_notes || rawData.Notes || rawData["Client Notes"] || "") as string,
    // Financial
    lifetime_value: (rawData.lifetime_value || rawData.ltv || rawData["Lifetime Value"] || 0) as number,
    monthly_retainer: (rawData.monthly_retainer || rawData.retainer || rawData["Monthly Retainer"] || 0) as number,
    // Social
    instagram_handle: (rawData.instagram_handle || rawData.instagram || rawData.Instagram || "") as string,
    linkedin_url: (rawData.linkedin_url || rawData.linkedin || rawData.LinkedIn || "") as string,
    // Sales/Opportunity fields
    brand: (rawData.brand || rawData.platform || "") as ClientRecord["brand"],
    pitch_value: (rawData.pitch_value || rawData.deal_value || 0) as number,
    source: (rawData.source || rawData.lead_source || "") as string,
    is_opportunity: (rawData.is_opportunity || false) as boolean,
    ref: parseRef(rawData.ref)?.ref,
    from_ref: parseRef(rawData.from_ref)?.ref,
    client_id: (rawData.client_id || undefined) as string | undefined,
    disposition: (rawData.disposition || undefined) as ClientRecord["disposition"],
    doc: (rawData.doc || undefined) as ClientRecord["doc"],
    web_links: (rawData.web_links || []) as string[],
    docs: (rawData.docs || []) as string[],
    // Archive fields
    is_archived: (rawData.is_archived || false) as boolean,
    archived_at: (rawData.archived_at || undefined) as string | undefined,
    // Tags
    tags: (rawData.tags || []) as string[],
    // Whose it is (lib/deal-owners.ts)
    created_by: typeof rawData.created_by === "string" && rawData.created_by.trim() ? rawData.created_by.trim() : undefined,
    assigned_to_key: typeof rawData.assigned_to_key === "string" && rawData.assigned_to_key.trim() ? rawData.assigned_to_key.trim() : undefined,
    // Timestamps
    created_at: (rawData.created_at || new Date().toISOString()) as string,
    updated_at: (rawData.updated_at || new Date().toISOString()) as string,
  }
}

export async function getClients(options?: { fresh?: boolean; strict?: boolean }): Promise<ClientRecord[]> {
  const rawClients = await getAllFromCollection<Record<string, unknown>>(CLIENTS_COLLECTION, options)
  return rawClients.map(normalizeClientData)
}

export async function getClientById(id: string): Promise<ClientRecord | null> {
  const rawClient = await getById<Record<string, unknown>>(CLIENTS_COLLECTION, id)
  return rawClient ? normalizeClientData(rawClient) : null
}

/** What a caller gives to create a client or a deal: the two owners' keys are not among it (lib/deal-owners.ts). */
export type NewClient = Omit<ClientRecord, "id" | "created_at" | "updated_at" | "created_by" | "assigned_to_key">

/** The address behind an assignee's name, from the roster as it is now. A failed read throws, so the save fails: a deal is
    never stored with an assignee who cannot open it only because the roster was unreadable. */
async function readAssigneeAddress(name: unknown): Promise<string | null> {
  if (!assigneeKey(name)) return null
  const roster = await getDb().collection("crm_team_members").get()
  return assigneeAddress(name, roster.docs.map((d) => d.data()))
}

/** A new record with its creator and, on a deal, its assignee's address beside the name. */
async function withOwners(data: NewClient, createdBy: string | null): Promise<Omit<ClientRecord, "id" | "created_at" | "updated_at">> {
  const address = data.is_opportunity ? await readAssigneeAddress(data.assigned_to) : null
  return { ...stripClientSystemFields(data), ...dealCreatorStamp(createdBy), ...(address ? { assigned_to_key: address } : {}) }
}

/**
 * A save with the assignee's address kept true to the name beside it. The two are always written together:
 *  - a deal whose assignee changes gets the new one's address, or loses the old one when the new name gives none;
 *  - an assignee sent unchanged is left out of the write, and nothing is looked up. So a deal stored before the address
 *    existed gets none from an ordinary save, and a form opened before somebody handed the deal on cannot undo that;
 *  - a plain account has none: anyone may type its assignee. Nor does one that becomes a deal with that name kept.
 */
async function withAssigneeAddress(before: Record<string, unknown> | null, updates: Record<string, unknown>): Promise<Record<string, unknown>> {
  const wasDeal = Boolean(before?.is_opportunity)
  const isDeal = updates.is_opportunity === undefined ? wasDeal : Boolean(updates.is_opportunity)
  const clear = before?.assigned_to_key === undefined ? {} : { assigned_to_key: null }
  if (!isDeal) return { ...updates, ...clear }
  const { assigned_to, ...rest } = updates
  const changed = assigned_to !== undefined && assigneeKey(assigned_to) !== assigneeKey(before ? normalizeClientData(before).assigned_to : "")
  if (!changed) return wasDeal ? rest : { ...rest, ...clear }
  const address = await readAssigneeAddress(assigned_to)
  return { ...rest, assigned_to, ...(address ? { assigned_to_key: address } : clear) }
}

// An opportunity gets an OPP reference when it is created. A client is never given one. `ref` and `from_ref` are the
// store's to write: a caller cannot set or change them. Neither can it set the two owner keys that decide whose a deal is
// (lib/deal-owners.ts): `createdBy` is the session's sign-in address, and the assignee's is looked up here by name.
export async function createClient(
  data: NewClient,
  createdBy: string | null
): Promise<ClientRecord> {
  const rest = await withOwners(data, createdBy)
  return data.is_opportunity
    ? createDocumentWithRef<ClientRecord>(CLIENTS_COLLECTION, "OPP", rest)
    : createDocument<ClientRecord>(CLIENTS_COLLECTION, rest)
}

export async function updateClient(
  id: string,
  updates: Partial<ClientRecord>
): Promise<ClientRecord> {
  // A record that this update makes a live opportunity gets its OPP reference: one that has just become an
  // opportunity, or a closed or archived one reopened (lib/record-refs-backfill.ts numberOnUpdate, the founder's rule
  // of 2026-11-19). An open opportunity that merely lacks a reference is left to the backfill.
  const before = await getById<Record<string, unknown>>(CLIENTS_COLLECTION, id)
  const rest = (await withAssigneeAddress(before, stripClientSystemFields(updates) as Record<string, unknown>)) as Partial<ClientRecord>
  const updated = await updateDocument<ClientRecord>(CLIENTS_COLLECTION, id, rest)
  const asCandidate = (data: Record<string, unknown>) => ({ collection: CLIENTS_COLLECTION, id, type: "OPP" as const, data })
  if (!numberOnUpdate(before ? asCandidate(before) : null, asCandidate(updated as unknown as Record<string, unknown>))) return updated
  const assigned = await assignRefIfMissing(firestoreRefStore(getDb()), CLIENTS_COLLECTION, id, "OPP", { now: admin.firestore.FieldValue.serverTimestamp() })
  invalidateCache(CLIENTS_COLLECTION)
  return assigned ? { ...updated, ref: assigned.ref } : updated
}

/** The opportunity a reference names (`OPP-1045`), or null. */
export async function getOpportunityByRef(input: string): Promise<ClientRecord | null> {
  const parsed = parseRef(input)
  if (!parsed || parsed.type !== "OPP") return null
  const snap = await getDb().collection(CLIENTS_COLLECTION).where("ref", "==", parsed.ref).limit(1).get()
  const doc = snap.docs[0]
  return doc ? normalizeClientData({ ...doc.data(), id: doc.id }) : null
}

/**
 * Converts a lead to a client once, in one transaction (lib/lead-convert.ts, M12). Returns the outcome and, when a
 * client was written, the stored client. `createdBy` is who converted it, as in createClient.
 */
export async function convertLeadToClient(
  leadId: string,
  data: NewClient,
  createdBy: string | null,
): Promise<{ outcome: ConvertOutcome; client: ClientRecord | null }> {
  const db = getDb()
  const now = admin.firestore.FieldValue.serverTimestamp()
  const outcome = await convertLeadOnce(firestoreRefStore(db), {
    leadsCollection: CRM_COLLECTIONS.LEADS,
    clientsCollection: CLIENTS_COLLECTION,
    leadId,
    client: { ...((await withOwners(data, createdBy)) as Record<string, unknown>), created_at: now, updated_at: now },
    convertedAt: new Date().toISOString(),
    now,
  })
  if (outcome.status !== "converted") return { outcome, client: null }
  invalidateCache(CLIENTS_COLLECTION)
  const client = await getById<ClientRecord>(CLIENTS_COLLECTION, outcome.clientId)
  return { outcome, client }
}

/**
 * What still points at a client (M13): tasks that name it as their client or opportunity, opportunities whose parent
 * it is, leads converted into it, and core-model People or Organizations whose `legacy_refs` carry it. A hard delete
 * would leave every one of them dangling, so the delete is refused while any exists. A deal the person deleting may not
 * see (`maySee`) is not counted among them: `hidden` says only that something else is there (TSK-179).
 */
export async function getClientDependents(id: string, maySee: (deal: Record<string, unknown>) => boolean): Promise<ClientDependents> {
  const db = getDb()
  const [byClient, byOpportunity, childOpps, leads, people, orgs] = await Promise.all([
    getUnifiedTasks({ client_id: id }),
    getUnifiedTasks({ opportunity_id: id }),
    db.collection(CLIENTS_COLLECTION).where("client_id", "==", id).get(),
    db.collection(CRM_COLLECTIONS.LEADS).where("converted_to_client_id", "==", id).get(),
    db.collection(CRM_COLLECTIONS.PEOPLE).where("legacy_refs", "array-contains", { collection: CLIENTS_COLLECTION, id }).get(),
    db.collection(CRM_COLLECTIONS.ORGANIZATIONS).where("legacy_refs", "array-contains", { collection: CLIENTS_COLLECTION, id }).get(),
  ])
  const children = childOpps.docs.filter((d) => d.id !== id)
  const seen = children.filter((d) => maySee(d.data()))
  return {
    tasks: new Set([...byClient, ...byOpportunity].map((t) => t.id)).size,
    opportunities: seen.length,
    leads: leads.size,
    coreRecords: people.size + orgs.size,
    ...(seen.length < children.length ? { hidden: true } : {}),
  }
}

/**
 * Deletes a client only when nothing points at it (M13). Refusing is the least destructive choice: a cascade would
 * silently delete or orphan tasks and opportunities, and archiving would need a client status that does not exist.
 * A refused delete returns the counts so the caller can say what to move or close first.
 */
export async function deleteClient(id: string, maySee: (deal: Record<string, unknown>) => boolean): Promise<{ deleted: true } | { deleted: false; dependents: ClientDependents }> {
  const dependents = await getClientDependents(id, maySee)
  if (clientDeleteRefusal(dependents)) return { deleted: false, dependents }
  await deleteDocument(CLIENTS_COLLECTION, id)
  return { deleted: true }
}

export async function getClientsByStatus(status: string): Promise<ClientRecord[]> {
  try {
    const db = getDb()
    const snapshot = await db
      .collection(CLIENTS_COLLECTION)
      .where("status", "==", status)
      .get()
    const rawClients = snapshot.docs
      .map((doc) => {
        const data = doc.data()
        return data ? { ...data, id: doc.id } as Record<string, unknown> : null
      })
      .filter((item): item is Record<string, unknown> => item !== null)
    return rawClients.map(normalizeClientData)
  } catch (error) {
    console.error("Error fetching clients by status:", error)
    throw error
  }
}

// ============================================
// COHORTS & BUILDERS (Digital Canvas program)
// ============================================

export async function getCohorts(options?: { fresh?: boolean }): Promise<Cohort[]> {
  return getAllFromCollection<Cohort>(CRM_COLLECTIONS.COHORTS, options)
}

export async function getCohortById(id: string): Promise<Cohort | null> {
  return getById<Cohort>(CRM_COLLECTIONS.COHORTS, id)
}

export async function getCohortBySlug(slug: string): Promise<Cohort | null> {
  try {
    const db = getDb()
    const snapshot = await db.collection(CRM_COLLECTIONS.COHORTS).where("slug", "==", slug).limit(1).get()
    if (snapshot.empty) return null
    return docToData<Cohort>(snapshot.docs[0])
  } catch (error) {
    console.error("Error fetching cohort by slug:", error)
    return null
  }
}

export async function createCohort(
  data: Omit<Cohort, "id" | "created_at" | "updated_at">
): Promise<Cohort> {
  return createDocument<Cohort>(CRM_COLLECTIONS.COHORTS, data)
}

export async function updateCohort(id: string, updates: Partial<Cohort>): Promise<Cohort> {
  return updateDocument<Cohort>(CRM_COLLECTIONS.COHORTS, id, updates)
}

export async function deleteCohort(id: string): Promise<void> {
  return deleteDocument(CRM_COLLECTIONS.COHORTS, id)
}

export async function getBuilders(): Promise<Builder[]> {
  return getAllFromCollection<Builder>(CRM_COLLECTIONS.BUILDERS)
}

export async function getBuildersByCohort(cohortId: string): Promise<Builder[]> {
  try {
    const db = getDb()
    const snapshot = await db
      .collection(CRM_COLLECTIONS.BUILDERS)
      .where("cohortId", "==", cohortId)
      .get()
    return snapshot.docs
      .map((doc) => docToData<Builder>(doc))
      .filter((b): b is Builder => b !== null)
  } catch (error) {
    console.error("Error fetching builders by cohort:", error)
    throw error
  }
}

export async function createBuilder(
  data: Omit<Builder, "id" | "created_at" | "updated_at">
): Promise<Builder> {
  return createDocument<Builder>(CRM_COLLECTIONS.BUILDERS, data)
}

export async function updateBuilder(id: string, updates: Partial<Builder>): Promise<Builder> {
  return updateDocument<Builder>(CRM_COLLECTIONS.BUILDERS, id, updates)
}

export async function deleteBuilder(id: string): Promise<void> {
  return deleteDocument(CRM_COLLECTIONS.BUILDERS, id)
}

export async function getCohortTasksByCohort(cohortId: string): Promise<CohortTask[]> {
  try {
    const db = getDb()
    const snapshot = await db
      .collection(CRM_COLLECTIONS.COHORT_TASKS)
      .where("cohortId", "==", cohortId)
      .get()
    return snapshot.docs
      .map((doc) => docToData<CohortTask>(doc))
      .filter((t): t is CohortTask => t !== null)
  } catch (error) {
    console.error("Error fetching cohort tasks:", error)
    throw error
  }
}

export async function createCohortTask(
  data: Omit<CohortTask, "id" | "created_at" | "updated_at">
): Promise<CohortTask> {
  return createDocument<CohortTask>(CRM_COLLECTIONS.COHORT_TASKS, data)
}

export async function updateCohortTask(id: string, updates: Partial<CohortTask>): Promise<CohortTask> {
  return updateDocument<CohortTask>(CRM_COLLECTIONS.COHORT_TASKS, id, updates)
}

export async function deleteCohortTask(id: string): Promise<void> {
  return deleteDocument(CRM_COLLECTIONS.COHORT_TASKS, id)
}

export async function getCohortTaskById(id: string): Promise<CohortTask | null> {
  return getById<CohortTask>(CRM_COLLECTIONS.COHORT_TASKS, id)
}

// Append a comment (read-modify-write). Fine at cohort scale; the author +
// timestamp are stamped server-side by the caller.
export async function appendCohortTaskComment(id: string, comment: TaskComment): Promise<CohortTask> {
  const task = await getCohortTaskById(id)
  if (!task) throw new Error("Cohort task not found")
  const comments = [...(task.comments ?? []), comment]
  return updateCohortTask(id, { comments })
}

// ---- Painpoints (Section 4 — the program's intake front door) ----

export async function getPainpoints(options?: { fresh?: boolean }): Promise<Painpoint[]> {
  return getAllFromCollection<Painpoint>(CRM_COLLECTIONS.PAINPOINTS, options)
}

export async function getPainpointById(id: string): Promise<Painpoint | null> {
  return getById<Painpoint>(CRM_COLLECTIONS.PAINPOINTS, id)
}

export async function getPainpointsByCohort(cohortId: string): Promise<Painpoint[]> {
  try {
    const db = getDb()
    const snapshot = await db
      .collection(CRM_COLLECTIONS.PAINPOINTS)
      .where("cohortId", "==", cohortId)
      .get()
    return snapshot.docs
      .map((doc) => docToData<Painpoint>(doc))
      .filter((p): p is Painpoint => p !== null)
  } catch (error) {
    console.error("Error fetching painpoints by cohort:", error)
    throw error
  }
}

export async function createPainpoint(
  data: Omit<Painpoint, "id" | "created_at" | "updated_at">
): Promise<Painpoint> {
  return createDocument<Painpoint>(CRM_COLLECTIONS.PAINPOINTS, data)
}

export async function updatePainpoint(id: string, updates: Partial<Painpoint>): Promise<Painpoint> {
  return updateDocument<Painpoint>(CRM_COLLECTIONS.PAINPOINTS, id, updates)
}

export async function deletePainpoint(id: string): Promise<void> {
  return deleteDocument(CRM_COLLECTIONS.PAINPOINTS, id)
}

// ============================================
// OPPORTUNITIES OPERATIONS
// ============================================
// Opportunities live in `crm_clients` (is_opportunity=true) — that's where the
// UI writes (the opportunity drawer POSTs to /api/admin/crm/clients) and where
// the kanban reads. The legacy `crm_opportunities` collection is orphaned
// (write-dead, stale "lead" seed data). Map a client-opportunity record to the
// `Opportunity` shape so the dashboard stats, pipeline view, and command palette
// all reflect the real data. disposition → stage: pitched→proposal, open/none→
// lead, won/lost pass straight through (only the closed-vs-open split drives the
// stats; the exact open stage only picks a pipeline column).
function clientOpportunityToOpportunity(c: ClientRecord): Opportunity {
  // disposition IS the funnel stage now — passthrough, defaulting a missing one
  // to the entry stage (Discovery).
  const stage: OpportunityStage = c.disposition ?? "discovery"
  return {
    id: c.id,
    created_at: c.created_at,
    updated_at: c.updated_at,
    // The opportunity's FK to its parent client row. Previously this was set to
    // c.id (self), which made getOpportunitiesByClient never match a real client.
    name: c.title || c.company_name || c.name || "Untitled opportunity",
    ref: c.ref,
    from_ref: c.from_ref,
    client_id: c.client_id || "",
    client_name: c.company_name || c.name,
    stage,
    value: c.pitch_value ?? 0,
    created_by: c.created_by,
    assigned_to_key: c.assigned_to_key,
  }
}

export async function getOpportunities(): Promise<Opportunity[]> {
  const clients = await getClients()
  return clients.filter((c) => c.is_opportunity).map(clientOpportunityToOpportunity)
}

export async function getOpportunityById(id: string): Promise<Opportunity | null> {
  const client = await getClientById(id)
  return client && client.is_opportunity ? clientOpportunityToOpportunity(client) : null
}

export async function getOpportunitiesByStage(stage: OpportunityStage): Promise<Opportunity[]> {
  return (await getOpportunities()).filter((o) => o.stage === stage)
}

export async function getOpportunitiesByClient(clientId: string): Promise<Opportunity[]> {
  return (await getOpportunities()).filter((o) => o.client_id === clientId)
}

// ============================================
// PM RECORDS OPERATIONS
// ============================================
const PM_RECORDS_COLLECTION = "crm_pm_records"

export async function getPMRecords(): Promise<PMRecord[]> {
  return getAllFromCollection<PMRecord>(PM_RECORDS_COLLECTION)
}

export async function getPMRecordById(id: string): Promise<PMRecord | null> {
  return getById<PMRecord>(PM_RECORDS_COLLECTION, id)
}

export async function createPMRecord(
  data: Omit<PMRecord, "id" | "created_at" | "updated_at">
): Promise<PMRecord> {
  return createDocument<PMRecord>(PM_RECORDS_COLLECTION, data)
}

export async function updatePMRecord(
  id: string,
  updates: Partial<PMRecord>
): Promise<PMRecord> {
  return updateDocument<PMRecord>(PM_RECORDS_COLLECTION, id, updates)
}

export async function deletePMRecord(id: string): Promise<void> {
  return deleteDocument(PM_RECORDS_COLLECTION, id)
}

// ============================================
// BUDGET VIEW OPERATIONS
// ============================================
const BUDGET_COLLECTION = "crm_budget_view"

export async function getBudgetViews(): Promise<BudgetView[]> {
  return getAllFromCollection<BudgetView>(BUDGET_COLLECTION)
}

export async function getBudgetViewById(id: string): Promise<BudgetView | null> {
  return getById<BudgetView>(BUDGET_COLLECTION, id)
}

export async function createBudgetView(
  data: Omit<BudgetView, "id" | "created_at" | "updated_at">
): Promise<BudgetView> {
  return createDocument<BudgetView>(BUDGET_COLLECTION, data)
}

export async function updateBudgetView(
  id: string,
  updates: Partial<BudgetView>
): Promise<BudgetView> {
  return updateDocument<BudgetView>(BUDGET_COLLECTION, id, updates)
}

export async function deleteBudgetView(id: string): Promise<void> {
  return deleteDocument(BUDGET_COLLECTION, id)
}

// ============================================
// MASTER LIST OPERATIONS
// ============================================
const MASTER_LIST_COLLECTION = "crm_master_list"

export async function getMasterList(): Promise<MasterListItem[]> {
  return getAllFromCollection<MasterListItem>(MASTER_LIST_COLLECTION)
}

export async function getMasterListItemById(id: string): Promise<MasterListItem | null> {
  return getById<MasterListItem>(MASTER_LIST_COLLECTION, id)
}

export async function createMasterListItem(
  data: Omit<MasterListItem, "id" | "created_at" | "updated_at">
): Promise<MasterListItem> {
  const result = await createDocument<MasterListItem>(MASTER_LIST_COLLECTION, data)
  // Also invalidate combined tasks cache if this is a task
  if (data.type === "task") {
    cache.delete("all_tasks_combined")
  }
  return result
}

export async function updateMasterListItem(
  id: string,
  updates: Partial<MasterListItem>
): Promise<MasterListItem> {
  const result = await updateDocument<MasterListItem>(MASTER_LIST_COLLECTION, id, updates)
  // Also invalidate combined tasks cache
  cache.delete("all_tasks_combined")
  return result
}

export async function deleteMasterListItem(id: string): Promise<void> {
  await deleteDocument(MASTER_LIST_COLLECTION, id)
  // Also invalidate combined tasks cache
  cache.delete("all_tasks_combined")
}

// ============================================
// DAILY SUMMARY OPERATIONS
// ============================================
const DAILY_SUMMARY_COLLECTION = "crm_daily_summary"

export async function getDailySummaries(): Promise<DailySummary[]> {
  return getAllFromCollection<DailySummary>(DAILY_SUMMARY_COLLECTION)
}

export async function getDailySummaryByDate(date: string): Promise<DailySummary | null> {
  try {
    const db = getDb()
    const snapshot = await db
      .collection(DAILY_SUMMARY_COLLECTION)
      .where("date", "==", date)
      .limit(1)
      .get()
    if (snapshot.empty) return null
    return docToData<DailySummary>(snapshot.docs[0])
  } catch (error) {
    console.error("Error fetching daily summary:", error)
    return null
  }
}

export async function createDailySummary(
  data: Omit<DailySummary, "id" | "created_at" | "updated_at">
): Promise<DailySummary> {
  return createDocument<DailySummary>(DAILY_SUMMARY_COLLECTION, data)
}

export async function updateDailySummary(
  id: string,
  updates: Partial<DailySummary>
): Promise<DailySummary> {
  return updateDocument<DailySummary>(DAILY_SUMMARY_COLLECTION, id, updates)
}

// ============================================
// TASKS OPERATIONS (Generic for all task lists)
// ============================================
const TASK_COLLECTIONS = {
  jake: "crm_tasks_jake",
  pm: "crm_tasks_pm",
  marc: "crm_tasks_marc",
  stacy: "crm_tasks_stacy",
  jesse: "crm_tasks_jesse",
  barb: "crm_tasks_barb",
  teams: "crm_tasks_teams",
  completed: "crm_tasks_completed",
} as const

type TaskOwner = keyof typeof TASK_COLLECTIONS

/** The per-person task collections the CRM reads before the unified-tasks migration has run. */
export const LEGACY_TASK_COLLECTIONS: readonly string[] = Object.values(TASK_COLLECTIONS)

export async function getTasks(owner: TaskOwner): Promise<Task[]> {
  return getAllFromCollection<Task>(TASK_COLLECTIONS[owner])
}

export async function getTaskById(owner: TaskOwner, id: string): Promise<Task | null> {
  return getById<Task>(TASK_COLLECTIONS[owner], id)
}

export async function createTask(
  owner: TaskOwner,
  data: Omit<Task, "id" | "created_at" | "updated_at">
): Promise<Task> {
  const result = await createDocumentWithRef<Task>(TASK_COLLECTIONS[owner], "TSK", stripRefFields(data))
  // Also invalidate combined tasks cache
  cache.delete("all_tasks_combined")
  return result
}

export async function updateTask(
  owner: TaskOwner,
  id: string,
  updates: Partial<Task>
): Promise<Task> {
  const before = await getById<Record<string, unknown>>(TASK_COLLECTIONS[owner], id)
  let result = await updateDocument<Task>(TASK_COLLECTIONS[owner], id, stripRefFields(updates))
  result = await numberReopenedTask(TASK_COLLECTIONS[owner], id, before, result)
  // Also invalidate combined tasks cache
  cache.delete("all_tasks_combined")
  return result
}

export async function deleteTask(owner: TaskOwner, id: string): Promise<void> {
  await deleteDocument(TASK_COLLECTIONS[owner], id)
  // Also invalidate combined tasks cache
  cache.delete("all_tasks_combined")
}

// Find a task across all collections when the owner is unknown or mismatched
// Returns the task and the actual owner collection it was found in
export async function findTaskInAnyCollection(
  id: string,
  preferredOwner?: TaskOwner
): Promise<{ task: Task; actualOwner: TaskOwner } | null> {
  // Check preferred owner first for efficiency
  if (preferredOwner) {
    const task = await getTaskById(preferredOwner, id)
    if (task) return { task, actualOwner: preferredOwner }
  }

  // Search all other collections
  const owners = Object.keys(TASK_COLLECTIONS) as TaskOwner[]
  for (const owner of owners) {
    if (owner === preferredOwner) continue
    const task = await getTaskById(owner, id)
    if (task) return { task, actualOwner: owner }
  }

  return null
}

// Delete all tasks from a specific owner's collection
export async function deleteAllTasksFromOwner(owner: TaskOwner): Promise<number> {
  const db = getDb()
  const collectionRef = db.collection(TASK_COLLECTIONS[owner])
  const snapshot = await collectionRef.get()
  
  if (snapshot.empty) {
    return 0
  }
  
  // Delete in batches of 500 (Firestore limit)
  const batchSize = 500
  let deleted = 0
  
  const docs = snapshot.docs
  for (let i = 0; i < docs.length; i += batchSize) {
    const batch = db.batch()
    const batchDocs = docs.slice(i, i + batchSize)
    
    for (const doc of batchDocs) {
      batch.delete(doc.ref)
    }
    
    await batch.commit()
    deleted += batchDocs.length
  }
  
  // Invalidate cache
  invalidateCache(TASK_COLLECTIONS[owner])
  cache.delete("all_tasks_combined")
  
  console.log(`[Firestore] Deleted ${deleted} tasks from ${owner}`)
  return deleted
}

// Get all tasks across all owners (parallel fetch for efficiency)
// Also includes tasks from the master list
export async function getAllTasks(): Promise<Task[]> {
  // Post-migration the unified `crm_tasks` collection is the single source of
  // truth — the legacy per-owner + master_list collections were cleaned up, so
  // combining them here would return nothing. Read the unified collection
  // instead (this is what /api/admin/crm's dashboard stats rely on).
  if (await isTaskMigrationCompleted()) {
    return getUnifiedTasks()
  }

  // Pre-migration: combine the legacy per-owner collections + master list.
  // Check cache first for the combined result
  const cacheKey = "all_tasks_combined"
  const cached = getCached<Task[]>(cacheKey)
  if (cached) {
    console.log("[Firestore] Cache hit for all tasks")
    return cached
  }

  // Fetch all task collections AND master list in PARALLEL
  const owners = Object.keys(TASK_COLLECTIONS) as TaskOwner[]
  const [taskArrays, masterList] = await Promise.all([
    Promise.all(owners.map((owner) => getTasks(owner))),
    getMasterList(),
  ])
  
  // Combine tasks from individual collections
  const tasksFromCollections = taskArrays.flat()
  
  // Convert master list items of type "task" to Task format
  // Based on Airtable migration data structure
  const tasksFromMasterList: Task[] = masterList
    .filter((item) => item.type === "task")
    .map((item) => {
      const rawItem = item as unknown as Record<string, unknown>
      
      // Extract title - primary field is "task", fallback to "name" or "production_name"
      const title = (rawItem.task as string) 
        || item.name 
        || (rawItem.production_name as string)
        || "Untitled Task"
      
      // Extract due date - primary field is "task_due_date", fallback to "due_date"
      const dueDate = (rawItem.task_due_date as string)
        || item.due_date 
        || undefined
      
      // Extract status - primary field is "task_status", fallback to "status"
      const rawStatus = (rawItem.task_status as string)
        || item.status 
        || "To Do"
      
      // Extract assignee - it's an array of {name, email, id} objects
      const assigneeArray = rawItem.assignee as Array<{ name?: string; email?: string; id?: string }> | undefined
      let assignedTo = "Unassigned"
      if (Array.isArray(assigneeArray) && assigneeArray.length > 0) {
        // Get first assignee's name and normalize it to full name
        const rawName = assigneeArray[0]?.name || "Unassigned"
        assignedTo = normalizeAssigneeName(rawName)
      } else if (item.owner && typeof item.owner === "string") {
        assignedTo = normalizeAssigneeName(item.owner)
      }
      
      // Extract description - check description field first, fallback to notes for backwards compatibility
      const description = (rawItem.description as string) || (rawItem.notes as string) || ""
      
      // Extract web links - check web_links array first, then fallback to legacy 'links' string format
      let webLinks: string[] = []
      if (rawItem.web_links && Array.isArray(rawItem.web_links)) {
        // New format: direct array of links
        webLinks = rawItem.web_links as string[]
      } else {
        // Legacy format: newline-separated string in 'links' field
        const links = rawItem.links as string | undefined
        if (links && typeof links === "string") {
          // Split by newlines or commas if multiple links
          const linkParts = links.split(/[\n,]/).map(l => l.trim()).filter(Boolean)
          webLinks.push(...linkParts)
        }
      }
      
      // Extract brand from production_name or team
      const productionName = rawItem.production_name as string | undefined
      let brand: Task["brand"] | undefined = undefined
      if (productionName) {
        // Map production names to brand types
        if (productionName.includes("434")) brand = "434 Media"
        else if (productionName.includes("TXMX") || productionName.includes("Boxing")) brand = "TXMX Boxing"
        else if (productionName.includes("Vemos") || productionName.includes("Vamos")) brand = "Vemos Vamos"
        else if (productionName.includes("DEVSA")) brand = "DEVSA"
        else if (productionName.includes("Digital Canvas")) brand = "Digital Canvas"
      }
      // Fallback to team array
      if (!brand && item.team && Array.isArray(item.team) && item.team.length > 0) {
        brand = item.team[0] as Task["brand"]
      }
      
      // Extract category as a tag
      const category = rawItem.category as string | undefined
      const tags = [...(item.tags || [])]
      if (category && !tags.includes(category)) {
        tags.push(category)
      }
      
      // Extract client info - check direct client fields first, then fallback to production_name
      const clientId = (rawItem.client_id as string) || undefined
      const clientName = (rawItem.client_name as string) || productionName || undefined
      
      // Extract comments from master list item
      const comments = rawItem.comments as Task["comments"] | undefined
      
      // Extract attachments from master list item
      const attachments = rawItem.attachments as Task["attachments"] | undefined
      
      // Extract tagged users from master list item
      const taggedUsers = rawItem.tagged_users as string[] | undefined
      
      // Extract secondary assigned to from master list item
      const secondaryAssignedTo = rawItem.secondary_assigned_to as string | string[] | undefined
      
      return {
        id: item.id,
        title,
        description,
        assigned_to: assignedTo,
        secondary_assigned_to: secondaryAssignedTo,
        status: mapMasterListStatusToTaskStatus(rawStatus) as Task["status"],
        priority: (item.priority || "medium") as Task["priority"],
        due_date: dueDate,
        client_id: clientId,
        client_name: clientName,
        tags,
        created_at: item.created_at,
        updated_at: item.updated_at,
        notes: description,
        brand,
        web_links: webLinks.length > 0 ? webLinks : undefined,
        is_opportunity: rawItem.is_opportunity as boolean | undefined,
        disposition: rawItem.disposition as Task["disposition"] | undefined,
        doc: rawItem.doc as Task["doc"] | undefined,
        comments: comments || [],
        attachments: attachments || [],
        tagged_users: taggedUsers || [],
      }
    })
  
  // Combine all tasks, with master list tasks first (most recent/active)
  const allTasks = [...tasksFromMasterList, ...tasksFromCollections]
  
  // Cache the combined result
  setCache(cacheKey, allTasks)
  console.log("[Firestore] Fetched", allTasks.length, "total tasks (", tasksFromMasterList.length, "from master list,", tasksFromCollections.length, "from collections)")
  
  return allTasks
}

// Helper to map master list status to task status
function mapMasterListStatusToTaskStatus(status: string): string {
  if (!status) return "not_started"
  
  const normalizedStatus = status.toLowerCase().trim().replace(/[_-]/g, " ")
  
  // Keyed on the NORMALIZED form above, which lower-cases and rewrites every
  // `_`/`-` to a space. A key containing an underscore can therefore never be
  // matched — the map used to carry six of those ("to_do", "in_progress",
  // "not_started", "ready_for_review", "pending_review", "on_hold"), all dead.
  //
  // It also declared "to do", "todo" and "ready for review" twice each, in two
  // blocks written at different times. JS keeps the last, so the earlier
  // Airtable-era values (not_started / in_progress) were already being
  // discarded at runtime. This is the same map with the unreachable and
  // overwritten entries removed and the rest grouped by target status —
  // every input resolves exactly as it did before.
  const statusMap: Record<string, string[]> = {
    to_do: ["to do", "todo"],
    in_progress: ["in progress", "inprogress", "active", "working", "started", "ongoing"],
    ready_for_review: ["ready for review", "review", "pending review"],
    completed: ["complete", "completed", "done", "finished", "closed"],
    // Blocked/held states have no column of their own — they land in not_started.
    not_started: [
      "pending", "not started", "notstarted", "new", "open",
      "blocked", "stuck", "waiting", "on hold", "onhold",
      "deferred", "postponed", "paused",
    ],
  }
  const lookup: Record<string, string> = Object.fromEntries(
    Object.entries(statusMap).flatMap(([target, aliases]) => aliases.map((a) => [a, target])),
  )
  
  return lookup[normalizedStatus] || "not_started"
}

// Move task to completed
export async function completeTask(
  owner: TaskOwner,
  id: string
): Promise<Task> {
  // Get the task
  const task = await getTaskById(owner, id)
  if (!task) throw new Error("Task not found")

  // Create in completed collection
  const completedTask = await createTask("completed", {
    ...task,
    status: "completed",
    completed_date: new Date().toISOString(),
  } as Omit<Task, "id" | "created_at" | "updated_at">)

  // Delete from original collection
  await deleteTask(owner, id)

  return completedTask
}

// Move task from completed back to owner collection (reactivate)
export async function uncompleteTask(
  id: string,
  newOwner: TaskOwner,
  newStatus: string
): Promise<Task> {
  // Get the task from completed collection
  const task = await getTaskById("completed", id)
  if (!task) throw new Error("Completed task not found")

  // Create in the new owner's collection with updated status
  const reactivatedTask = await createTask(newOwner, {
    ...task,
    status: newStatus,
    completed_date: "", // Clear the completed date
  } as Omit<Task, "id" | "created_at" | "updated_at">)

  // Delete from completed collection
  await deleteTask("completed", id)

  return reactivatedTask
}

// ============================================
// LEADS LIFECYCLE (Closed Won/Lost/Archived)
// ============================================
// The live closed-won/lost/archived lifecycle lives on crm_clients: opportunities
// carry disposition=closed_won|closed_lost (written by the kanban UI) and an
// is_archived flag. There is one source of truth — crm_clients.
//
// The crm_closed_won_leads / crm_closed_lost_leads / crm_archived_leads
// collections are a frozen, read-only Airtable import (_migrated_at 2025-12-30):
// real historical closed deals from the old CRM, with no dollar values or close
// dates carried over. Nothing in the app writes or reads them anymore, so the
// get*/create* helpers were retired. The data is kept in Firestore as a cold
// archive of pre-app deal history; do not wire it back into live surfaces.

// ============================================
// PLATFORMS OPERATIONS
// ============================================
const PLATFORMS_COLLECTION = "crm_platforms"

export async function getPlatforms(): Promise<Platform[]> {
  return getAllFromCollection<Platform>(PLATFORMS_COLLECTION)
}

export async function getPlatformById(id: string): Promise<Platform | null> {
  return getById<Platform>(PLATFORMS_COLLECTION, id)
}

export async function createPlatform(
  data: Omit<Platform, "id" | "created_at" | "updated_at">
): Promise<Platform> {
  return createDocument<Platform>(PLATFORMS_COLLECTION, data)
}

export async function updatePlatform(
  id: string,
  updates: Partial<Platform>
): Promise<Platform> {
  return updateDocument<Platform>(PLATFORMS_COLLECTION, id, updates)
}

export async function deletePlatform(id: string): Promise<void> {
  return deleteDocument(PLATFORMS_COLLECTION, id)
}

// ============================================
// SALES REPS OPERATIONS
// ============================================
const SALES_REPS_COLLECTION = "crm_sales_reps"

export async function getSalesReps(options?: { fresh?: boolean }): Promise<SalesRep[]> {
  return getAllFromCollection<SalesRep>(SALES_REPS_COLLECTION, options)
}

export async function getSalesRepById(id: string): Promise<SalesRep | null> {
  return getById<SalesRep>(SALES_REPS_COLLECTION, id)
}

export async function createSalesRep(
  data: Omit<SalesRep, "id" | "created_at" | "updated_at">
): Promise<SalesRep> {
  return createDocument<SalesRep>(SALES_REPS_COLLECTION, data)
}

export async function updateSalesRep(
  id: string,
  updates: Partial<SalesRep>
): Promise<SalesRep> {
  return updateDocument<SalesRep>(SALES_REPS_COLLECTION, id, updates)
}

export async function deleteSalesRep(id: string): Promise<void> {
  return deleteDocument(SALES_REPS_COLLECTION, id)
}

// ============================================
// PIE CHART OPERATIONS
// ============================================
const PIE_CHART_COLLECTION = "crm_barb_pie_chart"
const PIE_SLICES_COLLECTION = "crm_pie_slices"

export async function getPieCharts(): Promise<BarbPieChart[]> {
  return getAllFromCollection<BarbPieChart>(PIE_CHART_COLLECTION)
}

export async function getPieSlices(): Promise<PieSlice[]> {
  return getAllFromCollection<PieSlice>(PIE_SLICES_COLLECTION)
}

export async function getSlicesByChartId(chartId: string): Promise<PieSlice[]> {
  try {
    const db = getDb()
    const snapshot = await db
      .collection(PIE_SLICES_COLLECTION)
      .where("chart_id", "==", chartId)
      .orderBy("order", "asc")
      .get()
    return snapshot.docs
      .map((doc) => docToData<PieSlice>(doc))
      .filter((item): item is PieSlice => item !== null)
  } catch (error) {
    console.error("Error fetching pie slices:", error)
    throw error
  }
}

// ============================================
// PIPELINE VIEW
// ============================================
const PIPELINE_STAGES: { stage: OpportunityStage; label: string; color: string }[] = [
  { stage: "discovery", label: "Discovery", color: "#14b8a6" },
  { stage: "proposal", label: "Proposal", color: "#0ea5e9" },
  { stage: "closed_won", label: "Closed Won", color: "#22c55e" },
  { stage: "closed_lost", label: "Closed Lost", color: "#ef4444" },
]

export async function getPipelineView(): Promise<PipelineColumn[]> {
  try {
    const opportunities = await getOpportunities()

    return PIPELINE_STAGES.map(({ stage, label, color }) => {
      const stageOpportunities = opportunities.filter((o) => o.stage === stage)
      const totalValue = stageOpportunities.reduce(
        (sum, o) => sum + (o.value || 0),
        0
      )

      return {
        stage,
        label,
        color,
        opportunities: stageOpportunities,
        totalValue,
      }
    })
  } catch (error) {
    console.error("Error building pipeline view:", error)
    throw error
  }
}

// ============================================
// CONTENT POSTS (Social Calendar)
// ============================================
import type { ContentPost } from "../components/crm/types"

// Infer media kind from a URL's file extension. Conservative: only flags
// known video extensions as video, everything else (incl. unknown) as image —
// matches the legacy assumption that all assets were images.
function inferKindFromUrl(url: string): "image" | "video" {
  const clean = url.split("?")[0].toLowerCase()
  return /\.(mp4|mov|webm|m4v|avi|mkv)$/.test(clean) ? "video" : "image"
}

// Normalize a stored assets value to Asset[]. Existing posts persist assets as
// string[] (bare URLs); newer posts persist Asset[] objects. Reading both keeps
// old data working without a migration. Anything unrecognized is dropped.
function normalizeAssets(raw: unknown): import("../components/crm/types").Asset[] {
  if (!Array.isArray(raw)) return []
  const out: import("../components/crm/types").Asset[] = []
  for (const item of raw) {
    if (typeof item === "string") {
      out.push({ url: item, kind: inferKindFromUrl(item), source: "upload" })
    } else if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
      const a = item as Record<string, unknown>
      out.push({
        ...(a as object),
        url: a.url as string,
        kind: (a.kind as "image" | "video") || inferKindFromUrl(a.url as string),
      } as import("../components/crm/types").Asset)
    }
  }
  return out
}

export async function getContentPosts(): Promise<ContentPost[]> {
  const cacheKey = "collection:crm_content_posts"
  const cached = getCached<ContentPost[]>(cacheKey)
  if (cached) {
    console.log("[Firestore] Cache hit for content posts")
    return cached
  }

  try {
    const db = getDb()
    // Firestore orderBy excludes documents that omit the ordered field. Drafts
    // may legitimately have no date, so fetch all and order the visible posts
    // below instead of silently hiding them from the board.
    const snapshot = await db.collection(CRM_COLLECTIONS.CONTENT_POSTS).get()
    const results = snapshot.docs.filter(doc => doc.data().archived !== true).map((doc) => {
      const data = doc.data()
      return {
        ...data,
        id: doc.id,
        assets: normalizeAssets(data.assets),
        created_at: convertTimestamp(data.created_at),
        updated_at: convertTimestamp(data.updated_at),
      } as ContentPost
    })

    results.sort((a, b) => {
      const aDate = a.date_to_post || ""
      const bDate = b.date_to_post || ""
      if (aDate !== bDate) return aDate < bDate ? 1 : -1
      // Match Firestore's descending document-ID tie breaker; undated drafts
      // follow dated posts without assigning them a made-up schedule.
      return a.id === b.id ? 0 : a.id < b.id ? 1 : -1
    })

    setCache(cacheKey, results)
    console.log("[Firestore] Fetched", results.length, "content posts")
    return results
  } catch (error) {
    console.error("Error fetching content posts:", error)
    return []
  }
}

export async function getContentPostById(id: string): Promise<ContentPost | null> {
  try {
    const db = getDb()
    const doc = await db.collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id).get()
    if (!doc.exists) return null
    const data = doc.data()!
    return {
      ...data,
      id: doc.id,
      assets: normalizeAssets(data.assets),
      created_at: convertTimestamp(data.created_at),
      updated_at: convertTimestamp(data.updated_at),
    } as ContentPost
  } catch (error) {
    console.error("Error fetching content post:", id, error)
    return null
  }
}

/**
 * Creates a content post. With opts.id, the post is created under that id only if none exists there; otherwise the
 * post already there is returned unchanged (the content pipeline's one post per request, security log CP-5).
 */
export async function createContentPost(postData: Omit<ContentPost, "id" | "created_at" | "updated_at">, opts: { id?: string } = {}): Promise<ContentPost> {
  guardedContentUpdate({}, postData as unknown as Record<string, unknown>)
  try {
    const db = getDb()
    const FieldValue = admin.firestore.FieldValue
    const fields = { ...postData, created_at: FieldValue.serverTimestamp(), updated_at: FieldValue.serverTimestamp() }
    const col = db.collection(CRM_COLLECTIONS.CONTENT_POSTS)
    let docRef: FirebaseFirestore.DocumentReference
    if (opts.id) {
      docRef = col.doc(opts.id)
      // ALREADY_EXISTS (6): another run made it first; read and return that post.
      await docRef.create(fields).catch(e => { if ((e as { code?: number }).code !== 6) throw e })
    } else {
      docRef = await col.add(fields)
    }
    
    invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
    
    const createdDoc = await docRef.get()
    const data = createdDoc.data()!
    return {
      ...data,
      id: createdDoc.id,
      assets: normalizeAssets(data.assets),
      created_at: convertTimestamp(data.created_at),
      updated_at: convertTimestamp(data.updated_at),
    } as ContentPost
  } catch (error) {
    console.error("Error creating content post:", error)
    throw new Error("Failed to create content post")
  }
}

export async function updateContentPost(id: string, updates: Partial<ContentPost>, actor?: { email: string; name: string }): Promise<ContentPost> {
  try {
    const db = getDb()
    const FieldValue = admin.firestore.FieldValue
    const docRef = db.collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
    
    // Remove id from updates
    const { id: _, created_at: __, ...updateData } = updates
    
    await db.runTransaction(async tx => {
      const snap = await tx.get(docRef)
      if (!snap.exists) throw new MetaBlocked("Content post not found")
      const existing = snap.data()!
      if (existing.owned_meta_history && process.env.VERCEL_ENV !== "production") throw new MetaBlocked("Preview cannot change publisher records")
      if (existing.archived) throw new MetaBlocked("Archived content cannot be edited")
      if (existing.owned_meta && ("approvals" in updateData || "published_url" in updateData || "posted_at" in updateData || (updateData.status !== existing.status && ["approved", "scheduled", "posted"].includes(String(updateData.status))))) throw new MetaBlocked("Use version-bound publisher approval and results")
      let guardView = existing
      if (existing.owned_meta?.started) {
        const batch = (await tx.get(docRef.collection("owned_meta_batches").doc(existing.owned_meta.batchId))).data() as MetaBatch | undefined
        // A new revision can supersede settled or unpublished work, never an active/unknown final call.
        if (batch && !batch.claim && Object.values(batch.jobs).every(j => !j.finalIntent || j.status === "verified" || j.status === "operator_confirmed")) guardView = { ...existing, owned_meta: { ...existing.owned_meta, started: false } }
      }
      let protectedUpdates = guardedContentUpdate(guardView, updateData as Record<string, unknown>)
      // Moving an approved or scheduled post out of Schedule (the status menu) withdraws its approval, exactly as Send
      // back to Review does; otherwise its approved batch would stay publishable.
      const leaving = typeof protectedUpdates.status === "string" && ["approved", "scheduled"].includes(String(existing.status)) && !["approved", "scheduled", "posted"].includes(protectedUpdates.status)
      // A caller writing its own decision (the reject route) keeps it; publisher posts can't take one (guarded above).
      if (leaving && !("approvals" in updateData) && protectedUpdates.owned_meta !== null) {
        const batchRef = existing.owned_meta?.batchId ? docRef.collection(META_BATCHES).doc(existing.owned_meta.batchId) : null
        const batch = batchRef ? (await tx.get(batchRef)).data() as MetaBatch | undefined : undefined
        // Where Send back would refuse (a publish already started, a hand post out), the status change goes through as
        // before: there the approval is history, not a pending publish.
        let plan: ReturnType<typeof sendBackPlan> | null = null
        try { plan = sendBackPlan(existing, batch, actor ?? { email: "", name: "Status change" }, new Date().toISOString(), "Status changed out of Schedule") } catch (err) { if (!(err instanceof MetaBlocked)) throw err }
        if (plan?.revokeBatch && batchRef) tx.update(batchRef, { revoked: true })
        if (plan) protectedUpdates = { ...protectedUpdates, ...plan.post, status: protectedUpdates.status }
      }
      tx.update(docRef, { ...protectedUpdates, updated_at: FieldValue.serverTimestamp() })
    })
    
    invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
    
    const updatedDoc = await docRef.get()
    const data = updatedDoc.data()!
    return {
      ...data,
      id: updatedDoc.id,
      assets: normalizeAssets(data.assets),
      created_at: convertTimestamp(data.created_at),
      updated_at: convertTimestamp(data.updated_at),
    } as ContentPost
  } catch (error) {
    console.error("Error updating content post:", id, error)
    throw new Error("Failed to update content post")
  }
}

/**
 * Delete hides a post; it never erases one. Every post is archived (`archived: true`): the board, the founder-review
 * queue and the pipeline's adopt path skip it, edits are refused, and the record stays, so a mistaken delete is undone
 * by clearing the flag.
 */
export async function deleteContentPost(id: string): Promise<void> {
  try {
    const db = getDb()
    const ref = db.collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref)
      if (!snap.exists) return
      if (snap.data()!.owned_meta_history && process.env.VERCEL_ENV !== "production") throw new MetaBlocked("Preview cannot archive publisher records")
      tx.update(ref, { archived: true, archived_at: new Date().toISOString(), updated_at: admin.firestore.FieldValue.serverTimestamp() })
    })
    invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
    console.log("[Firestore] Archived content post:", id)
  } catch (error) {
    console.error("Error deleting content post:", id, error)
    throw new Error("Failed to delete content post")
  }
}

// Look up a content post by its in-flight Higgsfield generation request id.
// Used by the generation webhook to match a completed job back to its post.
export async function getContentPostByGenerationRequestId(
  requestId: string,
): Promise<ContentPost | null> {
  try {
    const db = getDb()
    const snap = await db
      .collection(CRM_COLLECTIONS.CONTENT_POSTS)
      .where("generation_request_id", "==", requestId)
      .limit(1)
      .get()
    if (snap.empty) return null
    const doc = snap.docs[0]
    const data = doc.data()
    return {
      ...data,
      id: doc.id,
      assets: normalizeAssets(data.assets),
      created_at: convertTimestamp(data.created_at),
      updated_at: convertTimestamp(data.updated_at),
    } as ContentPost
  } catch (error) {
    console.error("Error fetching content post by generation request id:", error)
    return null
  }
}

// ============================================
// UNIFIED TASKS — single-collection model
// ============================================
// Once the migration has run, all task reads/writes go to a single
// `crm_tasks` collection. Pre-migration, these helpers fall back to the
// legacy per-rep + completed + master-list code paths.

const UNIFIED_TASKS = "crm_tasks"
const META_TASK_MIGRATION_KEY = "crm_meta:task_migration"

/**
 * Whether the unified-tasks migration has completed (lib/task-migration-flag.ts). Fails closed: a read that fails throws
 * TaskMigrationFlagUnreadable, so the caller's task read or write stops with an error rather than being sent to a
 * legacy collection nobody reads. Only a value actually read is cached.
 */
export async function isTaskMigrationCompleted(): Promise<boolean> {
  const cached = getCached<boolean>(META_TASK_MIGRATION_KEY)
  if (cached !== null) return cached
  try {
    const completed = await readTaskMigrationFlag(() => getDb().collection("crm_meta").doc("task_migration").get())
    setCache(META_TASK_MIGRATION_KEY, completed)
    return completed
  } catch (error) {
    console.error("[firestore-crm] Failed to read the task migration flag; nothing is read or written:", error)
    throw error
  }
}

/** Force a re-read of the migration flag (e.g. right after running the migration). */
export function invalidateTaskMigrationFlag(): void {
  cache.delete(META_TASK_MIGRATION_KEY)
}

export interface UnifiedTaskFilters {
  assignee?: string
  status?: string
  brand?: string
  client_id?: string
  opportunity_id?: string
  // Limit applied client-side after fetch
  limit?: number
}

/**
 * Get tasks (unified or legacy depending on migration status).
 * Filters are applied server-side when the migration is complete; otherwise
 * client-side after the existing legacy merge.
 */
export async function getUnifiedTasks(filters?: UnifiedTaskFilters): Promise<Task[]> {
  const migrated = await isTaskMigrationCompleted()

  let tasks: Task[]
  if (migrated) {
    const db = getDb()
    let query: FirebaseFirestore.Query = db.collection(UNIFIED_TASKS)
    // Apply at most one server-side equality filter to keep the index
    // requirements lean. Additional filters run client-side below.
    if (filters?.assignee) {
      query = query.where("assigned_to", "==", filters.assignee)
    } else if (filters?.client_id) {
      query = query.where("client_id", "==", filters.client_id)
    } else if (filters?.opportunity_id) {
      query = query.where("opportunity_id", "==", filters.opportunity_id)
    }
    const snap = await query.get()
    tasks = snap.docs.map((d) => ({ id: d.id, ...d.data() })) as Task[]
  } else {
    tasks = await getAllTasks()
  }

  if (filters?.assignee && !migrated) {
    tasks = tasks.filter((t) => t.assigned_to === filters.assignee)
  }
  if (filters?.status) tasks = tasks.filter((t) => t.status === filters.status)
  if (filters?.brand) tasks = tasks.filter((t) => t.brand === filters.brand)
  if (filters?.client_id && !migrated) {
    tasks = tasks.filter((t) => t.client_id === filters.client_id)
  }
  if (filters?.opportunity_id && !migrated) {
    tasks = tasks.filter((t) => t.opportunity_id === filters.opportunity_id)
  }
  if (filters?.limit) tasks = tasks.slice(0, filters.limit)
  return tasks
}

/** A task this update reopened (moved off completed, or un-archived) gets its TSK reference (numberOnUpdate). */
async function numberReopenedTask(collection: string, id: string, before: Record<string, unknown> | null, after: Task): Promise<Task> {
  const asCandidate = (data: Record<string, unknown>) => ({ collection, id, type: "TSK" as const, data })
  if (!numberOnUpdate(before ? asCandidate(before) : null, asCandidate(after as unknown as Record<string, unknown>))) return after
  const assigned = await assignRefIfMissing(firestoreRefStore(getDb()), collection, id, "TSK", { now: admin.firestore.FieldValue.serverTimestamp() })
  invalidateCache(collection)
  cache.delete("all_tasks_combined")
  return assigned ? { ...after, ref: assigned.ref } : after
}

/** `ref` and `from_ref` are the store's to write: a caller cannot set or change them on a task or an opportunity. */
function stripRefFields<T extends object>(data: T): T {
  return Object.fromEntries(Object.entries(data).filter(([k]) => k !== "ref" && k !== "from_ref")) as T
}

/** A client or deal write without the fields only the store writes: its references and its owners (lib/deal-owners.ts). */
function stripClientSystemFields<T extends object>(data: T): T {
  return withoutDealOwners(stripRefFields(data))
}

/** The task a reference names (`TSK-142`), or null. Before the unified-tasks migration it looks in each legacy collection. */
export async function getTaskByRef(input: string): Promise<Task | null> {
  const parsed = parseRef(input)
  if (!parsed || parsed.type !== "TSK") return null
  const db = getDb()
  const collections = (await isTaskMigrationCompleted()) ? [UNIFIED_TASKS] : Object.values(TASK_COLLECTIONS)
  for (const name of collections) {
    const snap = await db.collection(name).where("ref", "==", parsed.ref).limit(1).get()
    const doc = snap.docs[0]
    if (doc) return { id: doc.id, ...doc.data() } as Task
  }
  return null
}

export async function getUnifiedTaskById(id: string): Promise<Task | null> {
  const migrated = await isTaskMigrationCompleted()
  if (migrated) {
    const db = getDb()
    const snap = await db.collection(UNIFIED_TASKS).doc(id).get()
    if (!snap.exists) return null
    return { id: snap.id, ...snap.data() } as Task
  }
  // Pre-migration: search legacy collections + master list
  const found = await findTaskInAnyCollection(id)
  if (found) return found.task
  // Master list fallback — `getAllTasks()` includes master-list-derived tasks,
  // and a single-id lookup against the merged result is cheap enough.
  const all = await getAllTasks()
  return all.find((t) => t.id === id) ?? null
}

/**
 * A new To do row. It has a date and an owner, and is never deferred (lib/task-rule.ts): the callers see to both and say
 * so in words, and this refuses a caller that did not, so no code path can store such a row through here.
 */
export async function createUnifiedTask(
  data: Omit<Task, "id" | "created_at" | "updated_at" | "due_date"> & { due_date: string },
): Promise<Task> {
  const broken = newTaskProblem(data) ?? (hasOwner(data.assigned_to) ? null : OWNER_MISSING)
  if (broken) throw new Error(`createUnifiedTask: ${broken}`)
  const migrated = await isTaskMigrationCompleted()
  if (migrated) {
    const db = getDb()
    const FieldValue = admin.firestore.FieldValue
    const now = FieldValue.serverTimestamp()
    const { id } = await createWithRef(firestoreRefStore(db), UNIFIED_TASKS, "TSK", { ...stripRefFields(data), created_at: now, updated_at: now }, { now })
    invalidateCache(UNIFIED_TASKS)
    cache.delete("all_tasks_combined")
    const snap = await db.collection(UNIFIED_TASKS).doc(id).get()
    return { id: snap.id, ...snap.data() } as Task
  }
  // Legacy path: route to per-rep collection based on assigned_to
  const owner = legacyOwnerFromAssignee(data.assigned_to) as TaskOwner
  return createTask(owner, data)
}

export async function updateUnifiedTask(id: string, updates: Partial<Task>): Promise<Task> {
  const migrated = await isTaskMigrationCompleted()
  if (migrated) {
    const db = getDb()
    const FieldValue = admin.firestore.FieldValue
    const cleanUpdates: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(stripRefFields(updates))) {
      if (key === "id" || key === "created_at") continue
      if (value === null) cleanUpdates[key] = FieldValue.delete()
      else if (value !== undefined) cleanUpdates[key] = value
    }
    cleanUpdates.updated_at = FieldValue.serverTimestamp()
    const beforeSnap = await db.collection(UNIFIED_TASKS).doc(id).get()
    await db.collection(UNIFIED_TASKS).doc(id).update(cleanUpdates)
    invalidateCache(UNIFIED_TASKS)
    cache.delete("all_tasks_combined")
    const snap = await db.collection(UNIFIED_TASKS).doc(id).get()
    return numberReopenedTask(UNIFIED_TASKS, id, beforeSnap.exists ? (beforeSnap.data() ?? null) : null, { id: snap.id, ...snap.data() } as Task)
  }
  // Legacy path: locate task across collections, then update in place
  const found = await findTaskInAnyCollection(id)
  if (!found) throw new Error("Task not found")
  return updateTask(found.actualOwner, id, updates)
}

export async function deleteUnifiedTask(id: string): Promise<void> {
  const migrated = await isTaskMigrationCompleted()
  if (migrated) {
    const db = getDb()
    await db.collection(UNIFIED_TASKS).doc(id).delete()
    invalidateCache(UNIFIED_TASKS)
    cache.delete("all_tasks_combined")
    return
  }
  const found = await findTaskInAnyCollection(id)
  if (!found) throw new Error("Task not found")
  await deleteTask(found.actualOwner, id)
}

/**
 * Mark a task as completed — post-migration this is just a status flip;
 * pre-migration it preserves the legacy "move to crm_tasks_completed" behavior.
 */
export async function completeUnifiedTask(id: string): Promise<Task> {
  const migrated = await isTaskMigrationCompleted()
  if (migrated) {
    return updateUnifiedTask(id, {
      status: "completed",
      completed_date: new Date().toISOString(),
    })
  }
  const found = await findTaskInAnyCollection(id)
  if (!found) throw new Error("Task not found")
  return completeTask(found.actualOwner, id)
}

export async function uncompleteUnifiedTask(id: string, newStatus = "in_progress"): Promise<Task> {
  const migrated = await isTaskMigrationCompleted()
  if (migrated) {
    return updateUnifiedTask(id, { status: newStatus as Task["status"], completed_date: "" })
  }
  // Legacy: task is in `crm_tasks_completed`; need a destination owner
  const completed = await getTaskById("completed", id)
  if (!completed) throw new Error("Completed task not found")
  const owner = legacyOwnerFromAssignee(completed.assigned_to) as TaskOwner
  return uncompleteTask(id, owner, newStatus)
}

/**
 * One comment change on a task, made in a transaction against the comments stored now, so a note written since the
 * caller loaded the task (an assistant's, say) is never lost. `change` gets the stored array and the stored task, and
 * returns the new array (lib/task-comments.ts applyCommentOp); whatever it throws aborts the write and is rethrown. Null when no task has the
 * id. Invalidates as updateUnifiedTask does. Before the migration the task is found where the PUT's field save finds it.
 */
export async function changeUnifiedTaskComments<R extends { comments: TaskComment[] }>(
  id: string,
  change: (stored: unknown, task: Record<string, unknown>) => R,
): Promise<{ task: Task; result: R } | null> {
  let collection: string = UNIFIED_TASKS
  if (!(await isTaskMigrationCompleted())) {
    if (await getMasterListItemById(id)) collection = MASTER_LIST_COLLECTION
    else {
      const found = await findTaskInAnyCollection(id)
      if (!found) return null
      collection = TASK_COLLECTIONS[found.actualOwner]
    }
  }
  const db = getDb()
  const ref = db.collection(collection).doc(id)
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    if (!snap.exists) return null
    const data = snap.data() ?? {}
    const out = change(data.comments, data)
    tx.update(ref, { comments: out.comments, updated_at: admin.firestore.FieldValue.serverTimestamp() })
    return out
  })
  if (!result) return null
  invalidateCache(collection)
  cache.delete("all_tasks_combined")
  const snap = await ref.get()
  return { task: { id: snap.id, ...snap.data() } as Task, result }
}

function legacyOwnerFromAssignee(name: string | undefined): string {
  if (!name) return "teams"
  const map: Record<string, string> = {
    Jake: "jake",
    "Jacob Lee Miles": "jake",
    Marc: "marc",
    "Marcos Resendez": "marc",
    Stacy: "stacy",
    "Stacy Ramirez": "stacy",
    "Stacy Carrizales": "stacy",
    Jesse: "jesse",
    "Jesse Hernandez": "jesse",
    Barb: "barb",
    "Barbara Carreon": "barb",
    Nichole: "teams",
    "Nichole Snow": "teams",
  }
  return map[name] ?? "teams"
}

// Owned Meta history lives under the existing content record. No automatic TTL.
const META_BATCHES = "owned_meta_batches"
export async function createOwnedMetaDraft(id: string, input: Omit<MetaManifest, "revision">): Promise<MetaBatch> {
  const db = getDb(), ref = db.collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
  const batchId = crypto.randomUUID()
  const batch = await db.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists || snap.data()!.archived) throw new MetaBlocked("Content unavailable")
    const data = snap.data()!
    if (data.owned_meta_external || isExcludedPostId(id)) throw new MetaBlocked("This post was published outside the publisher and is excluded")
    if (data.owned_meta?.batchId) {
      const previous = await tx.get(ref.collection(META_BATCHES).doc(data.owned_meta.batchId))
      const old = previous.data() as MetaBatch | undefined
      if (old?.claim || old && Object.values(old.jobs).some(j => j.finalIntent && j.status !== "verified" && j.status !== "operator_confirmed")) throw new MetaBlocked("Resolve the current publishing attempt before making a new revision")
    }
    const next = draftBatch(batchId, { ...input, revision: Number(data.owned_meta_revision || 0) + 1 })
    tx.create(ref.collection(META_BATCHES).doc(batchId), next)
    tx.update(ref, { owned_meta: { batchId, hash: next.hash, started: false }, owned_meta_revision: next.manifest.revision, owned_meta_history: true, status: "needs_approval", updated_at: admin.firestore.FieldValue.serverTimestamp() })
    return next
  })
  invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
  return batch
}
export async function decideOwnedMeta(id: string, expectedRevision: number, expectedHash: string, decision: "approved" | "rejected", reviewer: { email: string; name: string }, note: string): Promise<MetaBatch> {
  const db = getDb(), ref = db.collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
  const batch = await db.runTransaction(async tx => {
    const post = await tx.get(ref), data = post.data()
    if (!data?.owned_meta || data.archived) throw new MetaBlocked("Publisher draft unavailable")
    const bRef = ref.collection(META_BATCHES).doc(data.owned_meta.batchId), b = (await tx.get(bRef)).data() as MetaBatch
    if (!b || b.claim || Object.values(b.jobs).some(j => j.finalIntent) || b.manifest.revision !== expectedRevision || data.owned_meta_revision !== expectedRevision || b.hash !== expectedHash || manifestHash(b.manifest) !== expectedHash) throw new MetaBlocked("Review changed or publication started; reload the exact manifest")
    const at = new Date().toISOString()
    // Approval fields are written once. A rejected/changed approval needs a new batch.
    if (b.approval || b.revoked) throw new MetaBlocked("This immutable revision already has a decision; create a new draft")
    if (decision === "approved") { if (!b.manifest.publicHostingApproved) throw new MetaBlocked("Public hosting must be approved"); b.approval = { by: reviewer.email, at, hash: expectedHash } }
    else b.revoked = true
    tx.set(bRef,b)
    tx.update(ref, { status:decision, approvals:[...(data.approvals || []), { decision,by_name:reviewer.name,by_email:reviewer.email,at,note,manifest_hash:expectedHash,manifest_revision:expectedRevision }],updated_at:admin.firestore.FieldValue.serverTimestamp() })
    return b
  })
  invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
  return batch
}
export function ownedMetaStore(): MetaStore {
  const refFor = (id: string) => getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
  return {
    async read(id) {
      const ref=refFor(id), post=await ref.get(), data=post.data()
      if (!data?.owned_meta) throw new MetaBlocked("No active publisher batch")
      const batch=(await ref.collection(META_BATCHES).doc(data.owned_meta.batchId).get()).data() as MetaBatch
      if (!batch) throw new MetaBlocked("Batch history missing")
      return { archived:data.archived === true,revision:data.owned_meta_revision,batch,...(data.owned_meta_external || isExcludedPostId(id)?{excluded:true}:{}) }
    },
    async update(id,fn) {
      const db=getDb(),ref=refFor(id)
      const result=await db.runTransaction(async tx => {
        const data=(await tx.get(ref)).data()
        if (!data?.owned_meta) throw new MetaBlocked("No active publisher batch")
        const bRef=ref.collection(META_BATCHES).doc(data.owned_meta.batchId),batch=(await tx.get(bRef)).data() as MetaBatch
        if (!batch) throw new MetaBlocked("Batch history missing")
        const oldHash=batch.hash,oldManifest=manifestHash(batch.manifest),oldApproval=JSON.stringify(batch.approval)
        const current:MetaRecord={archived:data.archived===true,revision:data.owned_meta_revision,batch:structuredClone(batch),...(data.owned_meta_external || isExcludedPostId(id)?{excluded:true}:{})}
        const {next,result}=fn(current)
        if (next) {
          if (next.batch.hash!==oldHash || manifestHash(next.batch.manifest)!==oldManifest || JSON.stringify(next.batch.approval)!==oldApproval) throw new MetaBlocked("Immutable batch changed")
          tx.set(bRef,next.batch)
          const complete=Object.values(next.batch.jobs).every(j=>j.status==="verified"||j.status==="operator_confirmed")
          tx.update(ref,{ "owned_meta.started":data.owned_meta.started || !!next.batch.claim, ...(complete?{status:"posted",posted_at:data.posted_at || publishedAtOf(next.batch) || new Date().toISOString()}:{}),updated_at:admin.firestore.FieldValue.serverTimestamp() })
        }
        return result
      })
      invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
      return result
    },
    async event(id,batchId,detail) { await refFor(id).collection(META_BATCHES).doc(batchId).collection("attempts").add(detail) },
  }
}
/**
 * Owner-reported publication outside the publisher. Excluded posts cannot be prepared,
 * approved or executed (assertApproved rejects them); history is kept. Never un-set by code.
 */
export async function excludeOwnedMetaPost(id: string, input: { by: string; evidence: string; links: string[] }): Promise<void> {
  const ref = getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
  await getDb().runTransaction(async tx => {
    const data = (await tx.get(ref)).data()
    if (!data) throw new MetaBlocked("Content unavailable")
    if (data.owned_meta?.batchId) {
      const batch = (await tx.get(ref.collection(META_BATCHES).doc(data.owned_meta.batchId))).data() as MetaBatch | undefined
      if (batch?.claim) throw new MetaBlocked("Wait for the active run to stop before excluding this post")
    }
    if (data.owned_meta_external) return
    tx.update(ref, { owned_meta_external: { by: input.by, at: new Date().toISOString(), evidence: input.evidence, links: input.links }, updated_at: admin.firestore.FieldValue.serverTimestamp() })
  })
  invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
}
/**
 * Canva connection for the publisher: one sealed token record (ciphertext only) with a version used as a
 * compare-and-set, because Canva refresh tokens are single-use and rotate on every refresh.
 */
export function canvaTokenStore(): import("./canva-export").CanvaTokenStore {
  const ref = () => getDb().collection("crm_meta").doc("owned_meta_canva")
  return {
    async read() { const d = (await ref().get()).data(); return d && typeof d.sealed === "string" && Number.isSafeInteger(d.version) ? { version: d.version, sealed: d.sealed, connectedBy: String(d.connectedBy || ""), connectedAt: String(d.connectedAt || "") } : null },
    async write(expectedVersion, record) {
      return getDb().runTransaction(async tx => {
        const current = (await tx.get(ref())).data()
        if ((current?.version ?? null) !== expectedVersion) return false
        tx.set(ref(), record)
        return true
      })
    },
  }
}
/** One-time connect state (PKCE verifier) keyed by a hash of `state`; consumed on read, valid 10 minutes. */
/** Designs created from brand templates, keyed by the caller's requestId (a retry returns the same design). */
export function canvaCreateLedger(): import("./canva-create").CreateLedger {
  const col = () => getDb().collection("crm_meta").doc("owned_meta_canva").collection("created")
  const key = (requestId: string) => createHash("sha256").update(requestId).digest("hex")
  return {
    async get(requestId) { const d = (await col().doc(key(requestId)).get()).data(); return d && d.requestId === requestId ? d.design as import("./canva-create").CreatedDesign : null },
    async put(requestId, design) { await col().doc(key(requestId)).set({ requestId, design, at: new Date().toISOString() }) },
  }
}
/** Video uploads to Canva by source URL (lib/canva-create.ts VideoUploadLedger), beside the design ledger. */
export function canvaVideoUploads(): import("./canva-create").VideoUploadLedger {
  const col = () => getDb().collection("crm_meta").doc("owned_meta_canva").collection("video_uploads")
  const key = (url: string) => createHash("sha256").update(url).digest("hex")
  return {
    async get(url) {
      const d = (await col().doc(key(url)).get()).data()
      return d && d.url === url && (d.path === "/url-asset-uploads" || d.path === "/asset-uploads") && typeof d.jobId === "string" && d.jobId && typeof d.startedAtMs === "number" ? { path: d.path, jobId: d.jobId, startedAtMs: d.startedAtMs, ...(typeof d.assetId === "string" && d.assetId ? { assetId: d.assetId } : {}) } : null
    },
    async put(url, value) { if (value) await col().doc(key(url)).set({ url, ...value, at: new Date().toISOString() }); else await col().doc(key(url)).delete() },
  }
}
/**
 * The Canva team folder new designs move into (Step 3 part 2), found by name and its id kept beside the ledger. The
 * name defaults to the folder the founder made ("434 Working Designs"); CANVA_WORKING_FOLDER_NAME overrides it.
 */
export function canvaWorkingFolder(): import("./canva-create").WorkingFolder {
  const ref = () => getDb().collection("crm_meta").doc("owned_meta_canva")
  const name = process.env.CANVA_WORKING_FOLDER_NAME?.trim() || "434 Working Designs"
  return {
    name,
    async get() { const d = (await ref().get()).data()?.working_folder; return d && d.name === name && typeof d.id === "string" ? d.id : null },
    async put(id) { await ref().set({ working_folder: id ? { id, name, at: new Date().toISOString() } : admin.firestore.FieldValue.delete() }, { merge: true }) },
  }
}
/**
 * The Create table's per-row run claim (lib/content-pipeline/create-run.ts claimRow), beside the Canva ledger. The lease
 * outlives the create-run route's maxDuration (800 s), so a run that died without releasing frees the row on its own.
 */
const CREATE_RUN_LEASE_MS = 15 * 60_000
const createRuns = () => getDb().collection("crm_meta").doc("owned_meta_canva").collection("create_runs")
export async function claimCreateRun(rowId: string, by: string, nowMs: number): Promise<boolean> {
  const ref = createRuns().doc(rowId)
  return getDb().runTransaction(async tx => {
    const d = (await tx.get(ref)).data()
    if (d?.running === true && typeof d.leaseUntilMs === "number" && d.leaseUntilMs > nowMs) return false
    tx.set(ref, { running: true, by, at: new Date(nowMs).toISOString(), leaseUntilMs: nowMs + CREATE_RUN_LEASE_MS })
    return true
  })
}
export async function releaseCreateRun(rowId: string): Promise<void> {
  await createRuns().doc(rowId).set({ running: false, releasedAt: new Date().toISOString() }, { merge: true })
}
export async function saveCanvaConnectState(stateHash: string, verifier: string, by: string, expiresAtMs: number): Promise<void> {
  await getDb().collection("crm_meta").doc("owned_meta_canva_pending").collection("states").doc(stateHash).create({ verifier, by, expiresAtMs })
}
export async function takeCanvaConnectState(stateHash: string, nowMs: number): Promise<{ verifier: string; by: string } | null> {
  const ref = getDb().collection("crm_meta").doc("owned_meta_canva_pending").collection("states").doc(stateHash)
  return getDb().runTransaction(async tx => {
    const d = (await tx.get(ref)).data()
    if (!d) return null
    tx.delete(ref)
    return typeof d.verifier === "string" && typeof d.expiresAtMs === "number" && d.expiresAtMs > nowMs ? { verifier: d.verifier, by: String(d.by) } : null
  })
}
/**
 * The post an intake request already created, if any (idempotency for repeated requests). A live post wins over an
 * archived (deleted) one: once the pipeline re-creates a deleted post, both carry the request id.
 */
export async function findContentPostByIntakeRequest(requestId: string): Promise<ContentPost | null> {
  const snap = await getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).where("intake.requestId", "==", requestId).limit(20).get()
  if (snap.empty) return null
  const doc = snap.docs.find(d => d.data().archived !== true) ?? snap.docs[0], data = doc.data()
  return { ...data, id: doc.id, assets: normalizeAssets(data.assets), created_at: convertTimestamp(data.created_at), updated_at: convertTimestamp(data.updated_at) } as ContentPost
}
/** The stored files still are the ones export_fingerprint names (an asset list written by another path may not be). */
function assetsMatchFingerprint(data: FirebaseFirestore.DocumentData): boolean {
  const assets: { sha256?: unknown }[] = Array.isArray(data.assets) ? data.assets : []
  if (!assets.length || !data.export_fingerprint || assets.some(a => typeof a?.sha256 !== "string")) return false
  return createHash("sha256").update(assets.map(a => a.sha256 as string).join("\n")).digest("hex") === data.export_fingerprint
}
/** A Create row's variations (plan v11.1 Step 3's drawer): its live posts, feed first. Read fresh, never cached. */
export async function getContentPostsByCreateRow(rowId: string): Promise<ContentPost[]> {
  const snap = await getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).where("create_row_id", "==", rowId).limit(20).get()
  return snap.docs.filter(d => d.data().archived !== true).map(doc => {
    const data = doc.data()
    return { ...data, id: doc.id, assets: normalizeAssets(data.assets), created_at: convertTimestamp(data.created_at), updated_at: convertTimestamp(data.updated_at) } as ContentPost
  }).sort((a, b) => (a.create_format === b.create_format ? a.id.localeCompare(b.id) : a.create_format === "feed" ? -1 : 1))
}
/** Send back to Review (Step 3 part 2): withdraws the post's approval in one transaction (owned-meta-publisher sendBackPlan). */
export async function sendBackToReview(id: string, actor: { email: string; name: string }, note = "Sent back to Review"): Promise<void> {
  const ref = getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
  await getDb().runTransaction(async tx => {
    const data = (await tx.get(ref)).data()
    if (!data) throw new MetaBlocked("Content post not found")
    const batchRef = data.owned_meta?.batchId ? ref.collection(META_BATCHES).doc(data.owned_meta.batchId) : null
    const batch = batchRef ? (await tx.get(batchRef)).data() as MetaBatch | undefined : undefined
    const plan = sendBackPlan(data, batch, actor, new Date().toISOString(), note)
    if (plan.revokeBatch && batchRef) tx.update(batchRef, { revoked: true })
    tx.update(ref, { ...plan.post, updated_at: admin.firestore.FieldValue.serverTimestamp() })
  })
  invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
}
/**
 * Approves a variation posted only by hand (TikTok, YouTube Shorts, LinkedIn): there is no publisher manifest, so the
 * approval binds what the reviewer was shown, checked here in the same transaction: the exact export set
 * (export_fingerprint), the caption, the post date and the platforms. Publisher variations use decideOwnedMeta.
 */
export async function approveHandPost(id: string, shown: { fingerprint: string; caption: string; date: string; platforms: string[] }, reviewer: { email: string; name: string }, handPosted: (platform: string) => boolean): Promise<void> {
  const ref = getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
  await getDb().runTransaction(async tx => {
    const data = (await tx.get(ref)).data()
    if (!data || data.archived || data.pipeline_outcome) throw new MetaBlocked("Content post unavailable")
    if (data.owned_meta) throw new MetaBlocked("This variation goes through the publisher; approve its manifest")
    if (data.status === "posted" || (Array.isArray(data.hand_posts) && data.hand_posts.length)) throw new MetaBlocked("This variation is already out")
    const platforms: string[] = Array.isArray(data.social_platforms) ? data.social_platforms : []
    if (!platforms.length || !platforms.every(handPosted)) throw new MetaBlocked("This variation has a publisher platform; approve it through the publisher")
    if (!data.canva_design_id || !assetsMatchFingerprint(data) || data.export_fingerprint !== shown.fingerprint
      || (data.social_copy ?? "") !== shown.caption || (data.date_to_post ?? "") !== shown.date || [...platforms].sort().join() !== [...shown.platforms].sort().join()) throw new MetaBlocked("The variation changed since it was shown; reload before approving")
    const at = new Date().toISOString()
    tx.update(ref, { status: "approved", approvals: [...(data.approvals || []), { decision: "approved", by_name: reviewer.name, by_email: reviewer.email, at, export_fingerprint: shown.fingerprint }], updated_at: admin.firestore.FieldValue.serverTimestamp() })
  })
  invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
}
/**
 * Records the live link of a hand post (one per platform), for the exact approved export set: the approval must cover
 * the post's current files (a hand-post approval naming its fingerprint, or the publisher's approved manifest holding
 * the same files), so a status set some other way, or new files after approval, can't be recorded as posted. A
 * variation posted only by hand becomes "posted" once every platform has its link; a publisher variation's status
 * stays with the publisher.
 */
export async function recordHandPost(id: string, input: { platform: string; url: string; by: string; expectedFingerprint: string }, handPosted: (platform: string) => boolean): Promise<void> {
  const ref = getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).doc(id)
  await getDb().runTransaction(async tx => {
    const data = (await tx.get(ref)).data()
    if (!data || data.archived || data.pipeline_outcome) throw new MetaBlocked("Content post unavailable")
    if (!["approved", "scheduled", "posted"].includes(data.status)) throw new MetaBlocked("Approve the variation before recording a hand post")
    if (!data.export_fingerprint || data.export_fingerprint !== input.expectedFingerprint || !assetsMatchFingerprint(data)) throw new MetaBlocked("The design changed since it was shown; reload")
    let covered = false
    if (data.owned_meta?.batchId) {
      const batch = (await tx.get(ref.collection(META_BATCHES).doc(data.owned_meta.batchId))).data() as MetaBatch | undefined
      covered = !!batch?.approval && !batch.revoked && createHash("sha256").update(batch.manifest.assets.map(a => a.sha256).join("\n")).digest("hex") === data.export_fingerprint
    } else {
      const approvals: { decision?: string; export_fingerprint?: string }[] = Array.isArray(data.approvals) ? data.approvals : []
      const last = approvals[approvals.length - 1]
      covered = last?.decision === "approved" && last.export_fingerprint === data.export_fingerprint
    }
    if (!covered) throw new MetaBlocked("These files aren't the approved ones; approve the row in the drawer first")
    const platforms: string[] = Array.isArray(data.social_platforms) ? data.social_platforms : []
    if (!handPosted(input.platform) || !platforms.includes(input.platform)) throw new MetaBlocked("That platform is not posted by hand on this variation")
    const posts: { platform: string; url: string }[] = Array.isArray(data.hand_posts) ? data.hand_posts : []
    if (posts.some(p => p.platform === input.platform)) throw new MetaBlocked("This platform's post is already recorded")
    const at = new Date().toISOString()
    const next = [...posts, { platform: input.platform, url: input.url, by: input.by, at, export_fingerprint: input.expectedFingerprint }]
    const allHand = platforms.every(handPosted), done = platforms.filter(handPosted).every(p => next.some(x => x.platform === p))
    tx.update(ref, { hand_posts: next, ...(allHand && done && data.status !== "posted" ? { status: "posted", posted_at: at, published_url: next[0].url } : {}), updated_at: admin.firestore.FieldValue.serverTimestamp() })
  })
  invalidateCache(CRM_COLLECTIONS.CONTENT_POSTS)
}
/** Approved batches that have started; the cron filters them to Meta-processing jobs. */
export async function listStartedOwnedMetaPostIds(limit = 50): Promise<string[]> {
  const snap = await getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).where("owned_meta.started", "==", true).where("status", "==", "approved").limit(limit).get()
  return snap.docs.map(d => d.id)
}
export async function ownedMetaPermissionBlocked(brand: MetaBrand, verifiedAt: string): Promise<boolean> {
  const doc=await getDb().collection("crm_meta").doc(`owned_meta_permission_${brand}`).get()
  const failedAt=doc.data()?.failed_at
  return !!failedAt && (!Number.isFinite(Date.parse(verifiedAt)) || Date.parse(verifiedAt)<=Date.parse(failedAt))
}
export async function blockOwnedMetaPermission(brand: MetaBrand): Promise<void> {
  await getDb().collection("crm_meta").doc(`owned_meta_permission_${brand}`).set({failed_at:new Date().toISOString()})
}

/** Runtime kill switch: deliberately bypasses every application list/config cache. */
export async function ownedMetaRuntimeEnabled(brand?: MetaBrand, readSwitch: () => Promise<unknown> = async () => (await getDb().collection("crm_meta").doc("owned_meta_enabled").get()).data()): Promise<boolean> {
  if(process.env.VERCEL_ENV!=="production")return false
  try {
    return runtimePublishingEnabled(await readSwitch(),brand)
  } catch { return false }
}

// Canva-bound content records (owned Meta workflow). The Canva token store is canvaTokenStore above (sealed).
export async function findContentPostByCanvaDesignId(designId: string): Promise<ContentPost | null> {
  const snap = await getDb().collection(CRM_COLLECTIONS.CONTENT_POSTS).where("canva_design_id", "==", designId).limit(5).get()
  const live = snap.docs.filter(d => d.data().archived !== true)
  if (!live.length) return null
  const data = live[0].data()
  return { ...data, id: live[0].id, assets: normalizeAssets(data.assets), created_at: convertTimestamp(data.created_at), updated_at: convertTimestamp(data.updated_at) } as ContentPost
}

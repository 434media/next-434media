import { getDb } from "./firebase-admin"
import { CRM_COLLECTIONS } from "../types/crm-types"

// The base ICP the prospecting translator is prompted with (TSK-130). Canonical in 434-context's system-of-record seed
// (`icp_base.json`), which the founder approves; the sor-sync loader writes it to Firestore and reads it back. This
// module only reads, so there is no write path and nothing to invalidate on write. It is internal: the ICP is 434's
// targeting, never returned from a public route (INTERNAL_COLLECTIONS in lib/sor/visibility.ts).
//
// Until TSK-130 it was a file in this repository, lib/prospecting/icp-base.md. This repository is public, so the text
// moved to the system of record, beside the cohorts it is read with, and the file was deleted. A missing document now
// stops the search (lib/prospecting/icp-context.ts).

const COLLECTION = CRM_COLLECTIONS.ICP_BASE
/** The one document: the seed row's key. */
export const ICP_BASE_DOC = "base"

// 30s in-memory cache, the cohorts' window (lib/firestore-icp-cohorts.ts), so a published change reaches the
// translator within half a minute and the prompt stays byte-identical between changes, which keeps the model's prompt
// cache warm.
const CACHE_TTL = 30 * 1000

export interface IcpBase {
  key: string
  /** The ICP as markdown, exactly as the seed holds it. */
  text: string
  source: string | null
  updated_at: string | null
}

/** What the reader needs of Firestore: one document by collection and id. */
export interface IcpBaseStore {
  collection(name: string): { doc(id: string): { get(): Promise<{ exists: boolean; data(): FirebaseFirestore.DocumentData | undefined }> } }
}

/**
 * The stored row, or throws when it exists but holds no text: a row with no ICP in it is a broken load, and the
 * translator must not run on a prompt missing its base.
 */
export function normalize(id: string, raw: FirebaseFirestore.DocumentData): IcpBase {
  if (typeof raw.text !== "string" || !raw.text.trim()) {
    throw new Error(`${COLLECTION}/${id} has no text`)
  }
  return {
    key: typeof raw.key === "string" && raw.key ? raw.key : id,
    text: raw.text,
    source: typeof raw.source === "string" ? raw.source : null,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
  }
}

let cache: { data: IcpBase | null; ts: number } | null = null

/** Drops the cached row. For tests; the loader writes outside this process, so nothing here writes. */
export function invalidateIcpBase(): void {
  cache = null
}

/**
 * The base ICP, or null when the document does not exist. A read error throws: the caller stops rather than prompt
 * without it. Cached for 30 seconds, a missing document included.
 */
export async function getIcpBase(store: IcpBaseStore = getDb()): Promise<IcpBase | null> {
  if (cache && Date.now() - cache.ts < CACHE_TTL) return cache.data
  const snap = await store.collection(COLLECTION).doc(ICP_BASE_DOC).get()
  const raw = snap.exists ? snap.data() : undefined
  const data = raw ? normalize(ICP_BASE_DOC, raw) : null
  cache = { data, ts: Date.now() }
  return data
}

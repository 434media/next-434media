import { endCreate, startCreate, type CreateLimitScope, type CreateLimitStore } from "./content-pipeline/create-limit"

/**
 * The Create table's per-person limit (SW-26; lib/content-pipeline/create-limit.ts), on Firestore:
 * `content_create_limits/<scope>__<hash of email>`, `{ starts, running }`, each read and written in one transaction.
 */
const COLLECTION = "content_create_limits"

export function firestoreCreateLimitStore(): CreateLimitStore {
  return {
    async transact(docId, fn) {
      const { getDb } = await import("./firebase-admin")
      const db = getDb()
      const ref = db.collection(COLLECTION).doc(docId)
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const out = fn(snap.exists ? snap.data() : undefined)
        if (out.record) tx.set(ref, { ...out.record, updatedAt: new Date().toISOString() })
        return out.result
      })
    },
  }
}

export const CREATE_LIMIT_UNREADABLE = "The Create limit could not be checked, so nothing ran. Try again."

/**
 * Starts a run under the person's limit for `scope`. Refused (429) when the limit says so; refused (503) when the limit
 * cannot be read (fails closed). Otherwise call `end()` when the run ends, whether it succeeded or threw (in a finally).
 */
export async function beginCreateRun(
  scope: CreateLimitScope,
  email: string,
  key: string,
  store: CreateLimitStore = firestoreCreateLimitStore(),
): Promise<{ refused: string; status: 429 | 503 } | { end: () => Promise<void> }> {
  const runId = crypto.randomUUID()
  let refused: string | null
  try {
    refused = await startCreate(store, scope, email, key, runId, Date.now())
  } catch (e) {
    console.error(`[create-limit] ${scope}: the limit could not be read:`, e instanceof Error ? e.message : e)
    return { refused: CREATE_LIMIT_UNREADABLE, status: 503 }
  }
  if (refused) return { refused, status: 429 }
  return {
    end: () =>
      endCreate(store, scope, email, runId, Date.now()).catch((e) =>
        console.error(`[create-limit] ${scope}: run ${runId} not marked ended; it lapses on its own:`, e instanceof Error ? e.message : e),
      ),
  }
}

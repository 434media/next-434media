import { Firestore, Timestamp } from "firebase-admin/firestore"
import { SCOPES, isKeyless, keylessAuthClient } from "./gcp-keyless"
import type { PilotTask } from "./pilot-migration"

/**
 * The pilot's tasks, read only (Polí slice 4b). Server only.
 *
 * The pilot keeps them in the named database `cos-crm-pilot` of the project `groovy-ego-462522-v2`. `getNamedDb`
 * cannot be used: it binds the database in whichever project this deployment's default store is (c434-staging on a
 * preview), so the project and database are fixed here, as lib/techday-db.ts fixes its own, and a wrong variable
 * cannot point this reader at another store. It uses this deployment's own Google access (the keyless exchange, or
 * GOOGLE_SERVICE_ACCOUNT_KEY), so it reads only where that account has been granted the pilot's project; a preview's
 * staging account has not, and there the read fails and the route says so.
 *
 * Read only by construction: the Firestore handle never leaves this module, and the one function exported lists
 * `crm_tasks`. Nothing here writes.
 */

export const PILOT_PROJECT_ID = "groovy-ego-462522-v2"
export const PILOT_DATABASE_ID = "cos-crm-pilot"
const PILOT_TASKS = "crm_tasks"

let pilotDb: Firestore | undefined

function pilotFirestore(): Firestore {
  if (pilotDb) return pilotDb
  if (isKeyless()) {
    pilotDb = new Firestore({ projectId: PILOT_PROJECT_ID, databaseId: PILOT_DATABASE_ID, authClient: keylessAuthClient(SCOPES.cloud) } as ConstructorParameters<typeof Firestore>[0])
  } else {
    const raw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY
    if (!raw) throw new Error("Pilot reader: no Google access is configured")
    const key = JSON.parse(raw) as { client_email?: string; private_key?: string }
    if (!key.client_email || !key.private_key) throw new Error("Pilot reader: GOOGLE_SERVICE_ACCOUNT_KEY has no client_email or private_key")
    pilotDb = new Firestore({ projectId: PILOT_PROJECT_ID, databaseId: PILOT_DATABASE_ID, credentials: { client_email: key.client_email, private_key: key.private_key } })
  }
  return pilotDb
}

/** Timestamps as ISO strings, at any depth; everything else as stored. */
export function toPlain(v: unknown): unknown {
  if (v instanceof Timestamp) return v.toDate().toISOString()
  if (v instanceof Date) return v.toISOString()
  if (Array.isArray(v)) return v.map(toPlain)
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, toPlain(x)]))
  return v
}

/** Every task in the pilot, read only. */
export async function readPilotTasks(): Promise<PilotTask[]> {
  const snap = await pilotFirestore().collection(PILOT_TASKS).get()
  return snap.docs.map((d) => ({ id: d.id, data: toPlain(d.data()) as Record<string, unknown> }))
}

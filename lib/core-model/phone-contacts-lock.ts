import "server-only"
import { getDb } from "@/lib/firebase-admin"

/**
 * One run at a time over the contacts that came from the phone, for at most five minutes (TSK-217). The sync that first
 * took this lock is gone; the unwind (./phone-contacts-unwind-server.ts) still does, so two batches never run together.
 * The document keeps its name.
 */
export const CONTACTS_LOCK = "google_contacts_lock"

export async function withContactsLock<T>(fn: () => Promise<T>): Promise<T | "busy"> {
  const db = getDb()
  const ref = db.collection("crm_meta").doc(CONTACTS_LOCK)
  const token = Math.random().toString(36).slice(2)
  const got = await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data()
    if (d && typeof d.until === "number" && d.until > Date.now()) return false
    tx.set(ref, { until: Date.now() + 300_000, token })
    return true
  })
  if (!got) return "busy"
  try {
    return await fn()
  } finally {
    await ref.delete().catch(() => {})
  }
}

import { getDb } from "./firebase-admin"
import { strongestReason, suppressionChange, type StoredSuppression } from "./suppression-record"

// Email suppression list for broadcasts. A suppressed email is never sent to,
// regardless of opt-in status — the record of someone who unsubscribed from a
// Resend broadcast (the unsubscribe route writes here, and also writes the
// opt-out back to Mailchimp so consent stays single-sourced).
//
// Doc id = lowercased email, so writes are naturally idempotent.

const COLLECTION = "email_suppression"

export interface SuppressionRecord {
  email: string
  reason: string
  ts: string
}

/** All suppressed emails (lowercased), as a Set for fast exclusion. */
export async function getSuppressedEmails(): Promise<Set<string>> {
  const snap = await getDb().collection(COLLECTION).get()
  return new Set(snap.docs.map((d) => String(d.data().email ?? "").toLowerCase()))
}

/** Records an unsubscribe click. A bounce or complaint already on the address is kept (lib/suppression-record.ts). */
export async function addSuppression(email: string, reason: string): Promise<void> {
  const e = email.toLowerCase().trim()
  if (!e) return
  const db = getDb()
  const ref = db.collection(COLLECTION).doc(e)
  await db.runTransaction(async (tx) => {
    const doc = await tx.get(ref)
    const change = suppressionChange(doc.exists ? (doc.data() as StoredSuppression) : undefined, reason, new Date().toISOString(), { replace: true })
    tx.set(ref, { email: e, ...change }, { merge: true })
  })
}

/**
 * Suppresses each address not already suppressed, in batches. An existing record keeps its first reason and time (an
 * unsubscribe-link record is never relabelled); a bounce or complaint is added beside them. Returns how many records
 * were written.
 */
export async function addSuppressions(emails: string[], reason: string, at = new Date().toISOString()): Promise<number> {
  const unique = [...new Set(emails.map((e) => e.toLowerCase().trim()).filter(Boolean))]
  if (!unique.length) return 0
  const db = getDb()
  const writes: Array<{ e: string; change: Record<string, string> }> = []
  for (let i = 0; i < unique.length; i += 300) {
    const refs = unique.slice(i, i + 300).map((e) => db.collection(COLLECTION).doc(e))
    for (const d of await db.getAll(...refs)) {
      const change = suppressionChange(d.exists ? (d.data() as StoredSuppression) : undefined, reason, at, { replace: false })
      if (change) writes.push({ e: d.id, change })
    }
  }
  for (let i = 0; i < writes.length; i += 400) {
    const batch = db.batch()
    for (const { e, change } of writes.slice(i, i + 400)) batch.set(db.collection(COLLECTION).doc(e), { email: e, ...change }, { merge: true })
    await batch.commit()
  }
  return writes.length
}

/**
 * Why an address is suppressed, or null when it is not: a bounce or complaint before a softer opt-out. A suppression
 * with no stored reason reads as "unknown", never as null, so it still counts as suppressed. Throws when the read fails: callers fail closed
 * (lib/outbound-gates.ts outreachConsentDecision).
 */
export async function suppressionReason(email: string): Promise<string | null> {
  const doc = await getDb().collection(COLLECTION).doc(email.toLowerCase().trim()).get()
  if (!doc.exists) return null
  return strongestReason(doc.data() ?? {})
}

/**
 * Records what Mailchimp answered when the opt-out was written there (lib/mailchimp-opt-out.ts). Merged onto the
 * suppression, so its reason and time stand.
 */
export async function recordMailchimpOptOut(email: string, outcome: string): Promise<void> {
  const e = email.toLowerCase().trim()
  if (!e) return
  await getDb()
    .collection(COLLECTION)
    .doc(e)
    .set({ mailchimp_opt_out: { outcome, at: new Date().toISOString() } }, { merge: true })
}

/**
 * Suppressions with this reason whose opt-out is not settled in Mailchimp (no recorded outcome, or one to retry),
 * oldest first, each with the suppression's time.
 */
export async function suppressionsAwaitingMailchimpOptOut(
  reason: string,
  settled: (outcome: unknown) => boolean,
): Promise<Array<{ email: string; since: string }>> {
  const snap = await getDb().collection(COLLECTION).where("reason", "==", reason).get()
  return snap.docs
    .map((d) => d.data())
    .filter((r) => !settled(r.mailchimp_opt_out?.outcome))
    .map((r) => ({ email: String(r.email ?? "").toLowerCase().trim(), since: String(r.ts ?? "") }))
    .filter((r) => r.email)
    .sort((a, b) => a.since.localeCompare(b.since))
}

export async function isSuppressed(email: string): Promise<boolean> {
  const doc = await getDb().collection(COLLECTION).doc(email.toLowerCase().trim()).get()
  return doc.exists
}

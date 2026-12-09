import { getDb } from "./firebase-admin"

// Per-campaign sent ledger — prevents double-emailing the same person across
// multiple broadcasts of the same campaign (e.g. a second audience that overlaps
// a first send). Each recipient is recorded under a campaign key; the next send
// of that campaign excludes anyone already in the ledger.

const COLLECTION = "broadcast_sends"
const docId = (campaign: string, email: string) => `${campaign}__${email.toLowerCase().trim()}`

/** Set of emails already sent for this campaign. */
export async function getSentEmails(campaign: string): Promise<Set<string>> {
  const snap = await getDb().collection(COLLECTION).where("campaign", "==", campaign).get()
  return new Set(snap.docs.map((d) => String(d.data().email ?? "").toLowerCase()))
}

/** Whether this one email was already sent for this campaign: one document read, for a single-recipient send. */
export async function hasSent(campaign: string, email: string): Promise<boolean> {
  const doc = await getDb().collection(COLLECTION).doc(docId(campaign, email)).get()
  return doc.exists
}

/** Record that these emails were sent for this campaign (idempotent by doc id). */
export async function recordSent(
  campaign: string,
  emails: string[],
  broadcastId: string,
): Promise<void> {
  const db = getDb()
  const ts = new Date().toISOString()
  for (let i = 0; i < emails.length; i += 400) {
    const batch = db.batch()
    for (const raw of emails.slice(i, i + 400)) {
      const email = raw.toLowerCase().trim()
      if (!email) continue
      batch.set(
        db.collection(COLLECTION).doc(docId(campaign, email)),
        { campaign, email, broadcastId, ts },
        { merge: true },
      )
    }
    await batch.commit()
  }
}

/**
 * Claims the ledger row for one address before a single-recipient send (review 2026-12-09, M2): in a transaction, the
 * row is created only if it does not exist. Returns true when this call made it, false when it was already there
 * (already sent, or another request holds it). Concurrent calls for one address: exactly one gets true. The row says
 * `claimed`; recordSent overwrites it with the message id once the send is accepted, and releaseClaim deletes it when
 * the send was refused, so a later sign-up can try again.
 */
export async function claimSent(campaign: string, email: string): Promise<boolean> {
  const db = getDb()
  const e = email.toLowerCase().trim()
  const ref = db.collection(COLLECTION).doc(docId(campaign, e))
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    if (snap.exists) return false
    tx.create(ref, { campaign, email: e, broadcastId: "claimed", ts: new Date().toISOString() })
    return true
  })
}

/** Gives back a claim whose send did not happen (claimSent). */
export async function releaseClaim(campaign: string, email: string): Promise<void> {
  await getDb().collection(COLLECTION).doc(docId(campaign, email)).delete()
}

import { createHash } from "node:crypto"
import { list, put } from "@vercel/blob"
import { getDb } from "../firebase-admin"
import { readAgentControls } from "../agent/controls"
import { invalidatePMCache } from "../firestore-project-management"
import { airtableReader, downloadAttachment } from "./airtable"
import { appendAttachment, PM_READ_TOKEN_ENV, REHOST_COLLECTIONS, text, type SlotRef } from "./plan"
import type { LedgerEntry, LedgerStatus, RehostDeps, RewriteResult, StoredDryRun } from "./run"

/**
 * The real dependencies for lib/airtable-rehost/run.ts: Firestore (the PM documents, the ledger, the dry runs and the
 * switch), the admin's Blob store (`blob-feed`, through BLOB_READ_WRITE_TOKEN as every other upload), and Airtable on the
 * founder's read-only token. The token is read here by name, at the point of use, and never logged or returned.
 */

/** The token, or null when the founder has not set it (or has removed it, which turns the route off). */
export function airtableToken(env: Record<string, string | undefined> = process.env): string | null {
  const v = env[PM_READ_TOKEN_ENV]
  return v && v.trim() ? v.trim() : null
}

/** The run's own stop switch. A missing document is "not stopped"; a failed read is stopped. */
export async function readRehostSwitch(): Promise<{ stopped: boolean }> {
  const snap = await getDb().collection(REHOST_COLLECTIONS.SWITCH.collection).doc(REHOST_COLLECTIONS.SWITCH.id).get()
  return { stopped: snap.exists ? snap.data()?.stopped === true : false }
}

export async function setRehostSwitch(stopped: boolean, by: string): Promise<void> {
  await getDb().collection(REHOST_COLLECTIONS.SWITCH.collection).doc(REHOST_COLLECTIONS.SWITCH.id)
    .set({ stopped, by, at: new Date().toISOString() })
}

/** Stopped when either switch says so: the run's own, or the agents' Stop all (which also reads stopped off Production). */
async function stopped(): Promise<boolean> {
  try {
    const [own, agents] = await Promise.all([readRehostSwitch(), readAgentControls()])
    return own.stopped || agents.stopped
  } catch (e) {
    console.error("[airtable-rehost] a stop switch could not be read; treating it as stopped:", e)
    return true
  }
}

/** Changes one link only if it still holds the Airtable URL the plan saw, in a transaction. */
async function rewrite(slot: SlotRef, newUrl: string): Promise<RewriteResult> {
  const db = getDb()
  const ref = db.collection(slot.collection).doc(slot.docId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    if (!snap.exists) return "missing" as const
    const data = snap.data() ?? {}
    if (slot.index === undefined) {
      if (text(data[slot.field])?.trim() !== slot.oldUrl) return "changed" as const
      tx.update(ref, { [slot.field]: newUrl })
      return "rewritten" as const
    }
    const arr = data[slot.field]
    if (!Array.isArray(arr)) return "changed" as const
    // The same position first; if the list was reordered, the same old URL wherever it now is.
    const at = text(arr[slot.index]?.url)?.trim() === slot.oldUrl
      ? slot.index
      : arr.findIndex((item) => text(item?.url)?.trim() === slot.oldUrl)
    if (at < 0) return "changed" as const
    const next = arr.slice()
    next[at] = { ...arr[at], url: newUrl }
    tx.update(ref, { [slot.field]: next })
    return "rewritten" as const
  })
}

/**
 * Appends an attached file to its document's list, in a transaction, once: an entry with the same URL, or one re-hosted from
 * the same Airtable attachment, means it is already there. A field that holds something other than a list is left alone.
 */
async function append(slot: SlotRef, newUrl: string): Promise<RewriteResult> {
  const add = slot.append
  if (!add) throw new Error("append needs an attached file")
  const db = getDb()
  const ref = db.collection(slot.collection).doc(slot.docId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    if (!snap.exists) return "missing" as const
    const next = appendAttachment((snap.data() ?? {})[slot.field], newUrl, add)
    if (typeof next === "string") return next
    tx.update(ref, { [slot.field]: next })
    return "appended" as const
  })
}

export function rehostDeps(token: string): RehostDeps {
  const db = getDb()
  const ledger = db.collection(REHOST_COLLECTIONS.LEDGER)
  const runs = db.collection(REHOST_COLLECTIONS.RUNS)
  return {
    airtable: airtableReader(token),
    async readDocs(collection) {
      const snap = await db.collection(collection).get()
      return snap.docs.map((d) => ({ id: d.id, data: d.data() }))
    },
    async readDoc(collection, id) {
      const snap = await db.collection(collection).doc(id).get()
      return snap.exists ? snap.data() ?? null : null
    },
    async rewrite(slot, newUrl) {
      const result = await rewrite(slot, newUrl)
      if (result === "rewritten") invalidatePMCache()
      return result
    },
    async append(slot, newUrl) {
      const result = await append(slot, newUrl)
      if (result === "appended") invalidatePMCache()
      return result
    },
    ledger: {
      async get(id) {
        const snap = await ledger.doc(id).get()
        return snap.exists ? (snap.data() as LedgerEntry) : null
      },
      async set(id, entry) {
        await ledger.doc(id).set(entry)
      },
      async statuses() {
        const snap = await ledger.select("status").get()
        return new Map(snap.docs.map((d) => [d.id, d.data().status as LedgerStatus]))
      },
    },
    runs: {
      async save(run) {
        const ref = await runs.add({ mode: "dry", ...run })
        return ref.id
      },
      async get(id) {
        if (!/^[A-Za-z0-9]{1,64}$/.test(id)) return null
        const snap = await runs.doc(id).get()
        const data = snap.data()
        return snap.exists && data?.mode === "dry" ? ({ id: snap.id, ...data } as StoredDryRun) : null
      },
    },
    stopped,
    download: (url) => downloadAttachment(url),
    blob: {
      async find(prefix) {
        const { blobs } = await list({ prefix, limit: 20 })
        return blobs.map((b) => ({ url: b.url, pathname: b.pathname, size: b.size }))
      },
      async put(pathname, bytes, contentType) {
        // Public like every admin upload, with a random suffix so the name cannot be guessed; never overwrites.
        const b = await put(pathname, Buffer.from(bytes), { access: "public", addRandomSuffix: true, allowOverwrite: false, contentType })
        return { url: b.url, pathname: b.pathname }
      },
      async read(url) {
        const res = await fetch(url, { cache: "no-store" })
        if (!res.ok) throw new Error(`The upload answered ${res.status} on read-back`)
        return new Uint8Array(await res.arrayBuffer())
      },
    },
    sha256: (bytes) => createHash("sha256").update(bytes).digest("hex"),
    now: () => Date.now(),
  }
}

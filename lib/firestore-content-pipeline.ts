import { FieldPath } from "firebase-admin/firestore"
import { getDb } from "./firebase-admin"
import { CRM_COLLECTIONS } from "../types/crm-types"
import { randomUUID } from "node:crypto"
import { LeaseLost, type McuDraft, type McuJob, type McuStore } from "./content-pipeline/store"
import { GENERATE_LIMIT, batchRunning, generateLimitDocId, generateRefusal, recentStarts, startsToCheck, type GenerateStart } from "./content-pipeline/generate-limit"
import type { McuSeeds } from "./content-pipeline/seeds"

/**
 * Firestore for the content pipeline: jobs and drafts with their leases, and the run-time settings (the MCU seeds).
 * No list cache: a lease must be read fresh, and the Generate panel polls for live state. Records hold the job or
 * draft as one JSON-clean object beside the lease fields (due, leaseUntil, attempts, leaseToken), as the pilot stored
 * them. leaseToken fences a step that outlives its lease (security log CP-5): see claim below.
 */
const JOBS = CRM_COLLECTIONS.CONTENT_PIPELINE_JOBS
const DRAFTS = CRM_COLLECTIONS.CONTENT_PIPELINE_DRAFTS
const CONFIG = CRM_COLLECTIONS.CONTENT_PIPELINE_CONFIG
const LIMITS = CRM_COLLECTIONS.CONTENT_PIPELINE_GENERATE_LIMITS
const SEEDS_DOC = "mcu_seeds"
const ICYMI_WINDOW_DOC = "icymi_window"
const CRON_SKIP_DOC = "cron_skip"

// Firestore rejects undefined; a JSON round trip drops it and keeps the record plain.
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export function firestorePipelineStore(db: FirebaseFirestore.Firestore = getDb()): McuStore {
  const jobs = db.collection(JOBS), drafts = db.collection(DRAFTS)
  const col = (k: "job" | "draft") => k === "job" ? jobs : drafts
  // The lease tokens this store took (claim), by "kind:id". Each run builds its own store, so a token here is this run's.
  // LOST marks a lease found taken by another run: every later write to that item is refused too, until a new claim.
  const held = new Map<string, string>()
  const LOST = "lost"
  const key = (k: "job" | "draft", id: string) => `${k}:${id}`
  /**
   * A write to a job or draft. While this store holds the item's lease, the write happens only if the stored token is
   * still this one; otherwise LeaseLost, and nothing is written. Without a lease (the Admin's own edits) it writes as
   * before.
   */
  const write = async (k: "job" | "draft", id: string, apply: (w: { set(data: object, mergeFields: string[]): void; update(data: object): void }) => void) => {
    const ref = col(k).doc(id), token = held.get(key(k, id))
    if (token === LOST) throw new LeaseLost(k, id)
    if (!token) {
      let op: Promise<unknown> = Promise.resolve()
      apply({ set: (data, mergeFields) => { op = ref.set(data, { mergeFields }) }, update: data => { op = ref.update(data) } })
      await op
      return
    }
    try {
      await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data()
        if (!current || current.leaseToken !== token) throw new LeaseLost(k, id)
        apply({ set: (data, mergeFields) => { tx.set(ref, data, { mergeFields }) }, update: data => { tx.update(ref, data) } })
      })
    } catch (e) {
      if (e instanceof LeaseLost) held.set(key(k, id), LOST)
      throw e
    }
  }
  // Ends this store's hold after release or backoff: forgotten when they wrote, kept as LOST when the lease was gone.
  const end = async (k: "job" | "draft", id: string, op: Promise<void>) => { await op; held.delete(key(k, id)) }
  return {
    createJob: (job, limit) => db.runTransaction(async tx => {
      const ref = jobs.doc(job.id), current = (await tx.get(ref)).data()
      if (current) return { created: false, job: current.job as McuJob }
      // Generate's limit (security log CP-8). The requester's record is read and written in this transaction, so two
      // presses at once are serialized and the second sees the first's start.
      let starts: GenerateStart[] | null = null
      const limitRef = db.collection(LIMITS).doc(generateLimitDocId(job.request.actorEmail))
      if (limit) {
        const values = limit.values ?? GENERATE_LIMIT
        const record = (await tx.get(limitRef)).data()
        starts = recentStarts(Array.isArray(record?.starts) ? record.starts as GenerateStart[] : [], limit.nowMs, values)
        let running = 0
        for (const s of startsToCheck(starts, limit.nowMs, values)) {
          const j = (await tx.get(jobs.doc(s.jobId))).data()?.job as McuJob | undefined
          const ds = j?.status === "drafting" && j.drafts.length ? (await tx.getAll(...j.drafts.map(id => drafts.doc(id)))).map(d => d.data()?.draft as McuDraft | undefined).filter((d): d is McuDraft => !!d) : []
          if (batchRunning(j ?? null, ds)) running++
        }
        const refused = generateRefusal(starts, running, limit.nowMs, values)
        if (refused) return { created: false, job, refused }
      }
      tx.set(ref, { job: clean(job), due: true, leaseUntil: 0, attempts: 0, createdAt: job.createdAt, actor: job.request.actorEmail })
      if (starts) tx.set(limitRef, { starts: [...starts, { jobId: job.id, at: limit!.nowMs }], updatedAt: new Date(limit!.nowMs).toISOString() })
      return { created: true, job }
    }),
    getJob: async id => ((await jobs.doc(id).get()).data()?.job as McuJob | undefined) ?? null,
    // mergeFields replaces the whole job or draft object and keeps the lease fields beside it. A plain merge kept every
    // field the new object no longer has: a cleared caption (undefined, dropped by clean) survived a subject switch
    // and a later step read it back (gate round 3, 2026-10-17: DT101-10 captioned for Raid Hunter, sourced for Thunder).
    saveJob: job => write("job", job.id, w => w.set({ job: clean(job) }, ["job"])),
    createDraft: async draft => { await drafts.doc(draft.id).create({ draft: clean(draft), due: true, leaseUntil: 0, attempts: 0, jobId: draft.jobId, createdAt: draft.createdAt }).catch(e => { if ((e as { code?: number }).code !== 6) throw e }) },
    getDraft: async id => ((await drafts.doc(id).get()).data()?.draft as McuDraft | undefined) ?? null,
    saveDraft: draft => write("draft", draft.id, w => w.set({ draft: clean(draft) }, ["draft"])),
    choosingDrafts: async () => (await drafts.where("draft.status", "==", "choosing").limit(20).get()).docs.map(d => d.id),
    // Each claim takes a fresh token. A run whose step outlived its lease, while another run claimed the item, no longer
    // holds the stored token, so its next save, release or backoff is refused (LeaseLost) instead of overwriting.
    claim: async (k, id, nowMs, leaseMs) => {
      const token = randomUUID()
      const attempts = await db.runTransaction(async tx => {
        const ref = col(k).doc(id), d = (await tx.get(ref)).data()
        if (!d || d.due !== true || (typeof d.leaseUntil === "number" && d.leaseUntil > nowMs)) return 0
        const n = (typeof d.attempts === "number" ? d.attempts : 0) + 1
        tx.update(ref, { leaseUntil: nowMs + leaseMs, attempts: n, leaseToken: token })
        return n
      })
      if (attempts) held.set(key(k, id), token)
      return attempts
    },
    // A step that finished cleanly resets the attempt count; only repeated failure of the same step closes the item.
    release: async (k, id, due) => {
      await end(k, id, write(k, id, w => w.update({ leaseUntil: 0, due, attempts: 0, leaseToken: "" })))
    },
    backoff: async (k, id, untilMs) => {
      await end(k, id, write(k, id, w => w.update({ leaseUntil: untilMs, leaseToken: "" })))
    },
    due: async (nowMs, limit) => {
      const out: { kind: "job" | "draft"; id: string; at: string }[] = []
      for (const k of ["job", "draft"] as const) {
        const snap = await col(k).where("due", "==", true).limit(25).get()
        for (const d of snap.docs) { const v = d.data(); if (!(typeof v.leaseUntil === "number" && v.leaseUntil > nowMs)) out.push({ kind: k, id: d.id, at: String(v.createdAt || "") }) }
      }
      return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, limit).map(({ kind, id }) => ({ kind, id }))
    },
    // ids are MCU-<KIND>-<YYYYMMDD>-NN. The pilot's drafts live in its own database, but every design it made is in
    // the Canva create ledger and every post it readied carries intake.requestId, both keyed by the bare draft id.
    highestDraftNumber: async prefix => {
      const end = `${prefix}\uf8ff`
      const [own, posts, designs] = await Promise.all([
        drafts.where(FieldPath.documentId(), ">=", prefix).where(FieldPath.documentId(), "<", end).select().get(),
        db.collection(CRM_COLLECTIONS.CONTENT_POSTS).where("intake.requestId", ">=", prefix).where("intake.requestId", "<", end).select("intake.requestId").get(),
        db.collection("crm_meta").doc("owned_meta_canva").collection("created").where("requestId", ">=", prefix).where("requestId", "<", end).select("requestId").get(),
      ])
      const ids = [...own.docs.map(d => d.id), ...posts.docs.map(d => String(d.get("intake.requestId") ?? "")), ...designs.docs.map(d => String(d.get("requestId") ?? ""))]
      return Math.max(0, ...ids.map(id => Number(/^\d{2,}/.exec(id.slice(prefix.length))?.[0] ?? 0)))
    },
    recentStories: async sinceIso => {
      const snap = await drafts.where("createdAt", ">=", sinceIso).limit(200).get()
      return snap.docs.map(doc => doc.data().draft as McuDraft | undefined).filter((d): d is McuDraft => !!d?.story).map(d => ({ draftId: d.id, jobId: d.jobId, title: d.story.title, primaryUrl: d.story.primaryUrl }))
    },
  }
}

/** Recent jobs with their drafts, newest first, for the Generate panel. */
export async function listRecentPipelineJobs(limit = 8): Promise<{ job: McuJob; drafts: McuDraft[] }[]> {
  const db = getDb()
  const snap = await db.collection(JOBS).orderBy("createdAt", "desc").limit(limit).get()
  const jobs = snap.docs.map(d => d.data().job as McuJob).filter(Boolean)
  const ids = [...new Set(jobs.flatMap(j => j.drafts ?? []))]
  const drafts = new Map<string, McuDraft>()
  for (let i = 0; i < ids.length; i += 30) {
    const refs = ids.slice(i, i + 30).map(id => db.collection(DRAFTS).doc(id))
    for (const s of refs.length ? await db.getAll(...refs) : []) { const d = s.data()?.draft as McuDraft | undefined; if (d) drafts.set(d.id, d) }
  }
  return jobs.map(job => ({ job, drafts: (job.drafts ?? []).map(id => drafts.get(id)).filter((d): d is McuDraft => !!d) }))
}

export const getMcuSeeds = (): Promise<McuSeeds | null> => getSeedsDoc(SEEDS_DOC)
/** A seeds document in content_pipeline_config by id (the Brands area reads the one a profile's sources name). */
export async function getSeedsDoc(docId: string): Promise<McuSeeds | null> {
  if (!/^[a-z0-9_-]{1,64}$/.test(docId)) return null
  const d = (await getDb().collection(CONFIG).doc(docId).get()).data()
  return d && typeof d.purpose === "string" && Array.isArray(d.orgs) ? {
    purpose: d.purpose, snapshot: String(d.snapshot ?? ""),
    cohorts: Array.isArray(d.cohorts) ? d.cohorts.map(String) : [],
    orgs: d.orgs, dt101Backlog: Array.isArray(d.dt101Backlog) ? d.dt101Backlog : [], dt101Covered: Array.isArray(d.dt101Covered) ? d.dt101Covered.map(String) : [],
    ...(typeof d.updatedAt === "string" ? { updatedAt: d.updatedAt } : {}), ...(typeof d.updatedBy === "string" ? { updatedBy: d.updatedBy } : {}),
  } : null
}
export async function saveMcuSeeds(seeds: McuSeeds): Promise<void> {
  await getDb().collection(CONFIG).doc(SEEDS_DOC).set(clean(seeds))
}

/**
 * The ICYMI lookback, a super-admin setting: null (the default, and when the document is missing) means the previous
 * Monday-to-Sunday week in America/Chicago; a number means the last N days, for a test run. 1–60 days.
 */
export interface IcymiWindowSetting { lookbackDays: number | null; updatedAt?: string; updatedBy?: string }
export async function getIcymiWindow(): Promise<IcymiWindowSetting> {
  const d = (await getDb().collection(CONFIG).doc(ICYMI_WINDOW_DOC).get()).data()
  const days = d?.lookbackDays
  return { lookbackDays: typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 60 ? days : null, ...(typeof d?.updatedAt === "string" ? { updatedAt: d.updatedAt } : {}), ...(typeof d?.updatedBy === "string" ? { updatedBy: d.updatedBy } : {}) }
}
export async function saveIcymiWindow(setting: IcymiWindowSetting): Promise<void> {
  await getDb().collection(CONFIG).doc(ICYMI_WINDOW_DOC).set(clean(setting))
}

/**
 * When the cron last recorded a skipped run (due work, but no runnable brand profile), so it records one at most an
 * hour rather than every minute. Claimed in a transaction: of two overlapping ticks, one records.
 */
export async function claimCronSkipRecord(nowMs: number, everyMs: number): Promise<boolean> {
  const db = getDb(), ref = db.collection(CONFIG).doc(CRON_SKIP_DOC)
  return db.runTransaction(async tx => {
    const last = (await tx.get(ref)).data()?.recordedAt
    if (typeof last === "string" && nowMs - Date.parse(last) < everyMs) return false
    tx.set(ref, { recordedAt: new Date(nowMs).toISOString() })
    return true
  })
}

/**
 * The morning story list's memory (lib/content-pipeline/story-list.ts): the day it last sent, and the stories it sent
 * in its last lists (at most STORY_LIST_KEEP), so a story is not suggested again the next morning and a second firing
 * on the same day sends nothing. One document per brand, `story_list_<brand>`.
 */
export const STORY_LIST_KEEP = 30
export interface StoryListSent { lastDay: string | null; items: { title: string; url: string; day: string }[] }
const storyListDoc = (brand: string) => `story_list_${brand.replace(/[^a-z0-9-]/g, "")}`
export async function getStoryListSent(brand: string): Promise<StoryListSent> {
  const d = (await getDb().collection(CONFIG).doc(storyListDoc(brand)).get()).data()
  const items = Array.isArray(d?.items) ? d.items.filter((i: unknown): i is StoryListSent["items"][number] => !!i && typeof (i as { url?: unknown }).url === "string" && typeof (i as { title?: unknown }).title === "string") : []
  return { lastDay: typeof d?.lastDay === "string" ? d.lastDay : null, items }
}
export async function saveStoryListSent(brand: string, day: string, sent: { title: string; url: string }[], before: StoryListSent): Promise<void> {
  const items = [...sent.map(s => ({ title: s.title, url: s.url, day })), ...before.items].slice(0, STORY_LIST_KEEP)
  await getDb().collection(CONFIG).doc(storyListDoc(brand)).set(clean({ lastDay: day, items, updatedAt: new Date().toISOString() }))
}

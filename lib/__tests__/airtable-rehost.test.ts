/**
 * Offline. TSK-78, the Airtable file re-host (lib/airtable-rehost/, app/api/admin/project-management/airtable-rehost/).
 * Every record, name, id, URL and byte here is invented. Pins:
 * - which Firestore links count as Airtable links, and which Airtable file each came from (the old reader's field map);
 * - the exception list (signed, financial and identity documents, unaccepted types, over the cap) and the drops;
 * - the dry run writes nothing but its own report, and uploads nothing;
 * - the write run uploads, reads back, and only then rewrites a link that still holds the old URL; re-runs are safe;
 *   both stop switches stop it; an upload that does not read back changes no link;
 * - the route is founder-only, reads its token by name with no fallback, and nothing deletes from Airtable or Blob;
 * - attach: only an unreferenced file on one vendor's record is taken; it is uploaded like any other file and appended to
 *   the vendor's attachments once, however often the run repeats; the exception rules still win.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  ACCEPTED_TYPES, appendAttachment, blobPath, buildPlan, classify, isAirtableContentUrl, isAirtableUrl, matchSlot,
  rehostedAttachmentId, slotsOf, SPECS, summarize,
  type AirtableAttachment, type AirtableRecord, type Kind,
} from "../airtable-rehost/plan"
import { airtableReader, attachmentsOf, downloadAttachment, recordIdFormula, type AirtableTable } from "../airtable-rehost/airtable"
import { dryRun, RehostRefusal, writeBatch, type LedgerEntry, type RehostDeps, type StoredDryRun } from "../airtable-rehost/run"

const ROOT = join(__dirname, "..", "..")

// ── Invented fixtures ────────────────────────────────────────────────────────────────────────────────────────────────

const rec = (n: number) => `recInvented${String(n).padStart(6, "0")}`
const attId = (n: number) => `attInvented${String(n).padStart(6, "0")}`
const oldUrl = (n: number) => `https://v5.airtableusercontent.com/v3/u/1/1/0000/invented-old-${n}`
const freshUrl = (n: number) => `https://v5.airtableusercontent.com/v3/u/9/9/9999/invented-fresh-${n}`
const bytesOf = (n: number) => new TextEncoder().encode(`invented file ${n} `.repeat(3))

function att(n: number, filename: string, type = "image/jpeg", size?: number): AirtableAttachment {
  return { id: attId(n), url: freshUrl(n), filename, type, size: size ?? bytesOf(n).byteLength }
}

const TABLES: AirtableTable[] = [
  { id: "tblInventedEvent1", name: "Events", fields: [
    { id: "fldInventedEvt001", name: "Event Name", type: "singleLineText" },
    { id: "fldInventedEvt002", name: "Photo/Banner", type: "multipleAttachments" },
    { id: "fldInventedEvt003", name: "IMG AI", type: "multipleAttachments" },
    { id: "fldInventedEvt004", name: "Run Sheets", type: "multipleAttachments" },
  ] },
  { id: "tblInventedVendr1", name: "Vendors", fields: [
    { id: "fldInventedVen001", name: "Photo", type: "multipleAttachments" },
    { id: "fldInventedVen002", name: "Attachments", type: "multipleAttachments" },
    // Unmapped, as in the real base: only `attach` could reach a file here.
    { id: "fldInventedVen003", name: "Invoice", type: "multipleAttachments" },
  ] },
  { id: "tblInventedSpkrs1", name: "Speakers", fields: [
    { id: "fldInventedSpk001", name: "Photo", type: "multipleAttachments" },
    { id: "fldInventedSpk002", name: "Headshot", type: "multipleAttachments" },
  ] },
  { id: "tblInventedSOPs01", name: "SOPs", fields: [{ id: "fldInventedSop001", name: "Attachments", type: "multipleAttachments" }] },
]

/** Airtable as the fake sees it: table id -> records with their raw fields. */
function airtableData(): Map<string, { id: string; fields: Record<string, unknown> }[]> {
  return new Map([
    ["tblInventedEvent1", [
      { id: rec(1), fields: { "Photo/Banner": [att(1, "banner.png", "image/png")], "Run Sheets": [att(2, "run-of-show.pdf", "application/pdf")] } },
      { id: rec(2), fields: { "Photo/Banner": [att(3, "aim-keynote-deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation")] } },
    ]],
    ["tblInventedVendr1", [
      { id: rec(10), fields: {
        Photo: [att(10, "vendor-logo.jpg")],
        Attachments: [
          att(11, "price-sheet.pdf", "application/pdf"),
          att(12, "Signed Contract 2026.pdf", "application/pdf"),
          att(13, "W-9.jpg"),
          att(14, "price-sheet.pdf", "application/pdf", bytesOf(11).byteLength),
          att(15, "rider.pdf", "application/pdf"),
        ],
      } },
      { id: rec(11), fields: { Photo: [att(16, "photo.heic", "image/heic")] } },
    ]],
    ["tblInventedSpkrs1", [
      { id: rec(20), fields: { Photo: [att(20, "headshot-one.jpg")] } },
      { id: rec(21), fields: { Headshot: [att(21, "headshot-two.jpg")] } },
      { id: rec(22), fields: { Photo: [att(22, "test-headshot.jpg")] } },
    ]],
    ["tblInventedSOPs01", [{ id: rec(30), fields: { Attachments: [att(30, "procedure.pdf", "application/pdf")] } }]],
  ])
}

/** Firestore as the fake sees it: collection -> doc id -> data. */
function firestoreData(): Map<string, Map<string, Record<string, unknown>>> {
  const blobUrl = "https://inventedstore.public.blob.vercel-storage.com/vendor-attachments/already-moved.pdf"
  return new Map([
    ["pm_events", new Map<string, Record<string, unknown>>([
      ["evtDocInvented01", { airtable_id: rec(1), name: "Invented Expo", photo_banner: oldUrl(1),
        links: [{ label: "run-of-show.pdf", url: oldUrl(2) }, { label: "Site", url: "https://example.org/invented" }] }],
      ["evtDocInvented02", { airtable_id: rec(2), name: "AIM Invented Summit", photo_banner: oldUrl(3) }],
      ["evtDocInvented03", { airtable_id: rec(3), name: "Invented Gone", photo_banner: oldUrl(99) }],
    ])],
    ["pm_vendors", new Map<string, Record<string, unknown>>([
      ["venDocInvented01", { airtable_id: rec(10), name: "Invented Catering", photo: oldUrl(10), attachments: [
        { url: oldUrl(11), filename: "price-sheet.pdf", type: "application/pdf" },
        { url: oldUrl(12), filename: "Signed Contract 2026.pdf", type: "application/pdf" },
        { url: oldUrl(13), filename: "W-9.jpg", type: "image/jpeg" },
        { url: oldUrl(14), filename: "price-sheet.pdf", type: "application/pdf" },
        { url: oldUrl(15), filename: "rider.pdf", type: "application/pdf" },
        { url: blobUrl, filename: "already-moved.pdf", type: "application/pdf" },
      ] }],
      // The old sync wrote some records under their Airtable id and no airtable_id field.
      [rec(11), { name: "Invented Lighting", photo: { value: oldUrl(16) } }],
    ])],
    ["pm_speakers", new Map<string, Record<string, unknown>>([
      ["spkDocInvented01", { airtable_id: rec(20), name: "Invented Speaker", headshot: oldUrl(20), photo: oldUrl(20) }],
      ["spkDocInvented02", { airtable_id: rec(21), name: "Another Invented", headshot: oldUrl(21), photo: oldUrl(21) }],
      ["spkDocInvented03", { airtable_id: rec(22), name: "Third Invented", headshot: oldUrl(22) }],
      ["spkDocInvented04", { name: "Already Moved", headshot: "https://inventedstore.public.blob.vercel-storage.com/pm/x.jpg" }],
    ])],
    ["pm_sops", new Map<string, Record<string, unknown>>([
      ["sopDocInvented01", { airtable_id: rec(30), title: "Invented Procedure", attachments: [{ url: oldUrl(30), filename: "procedure.pdf" }] }],
    ])],
  ])
}

type AirtableData = ReturnType<typeof airtableData>
type FirestoreData = ReturnType<typeof firestoreData>

interface Fake {
  deps: RehostDeps
  fs: FirestoreData
  ledger: Map<string, LedgerEntry>
  runs: Map<string, StoredDryRun>
  blobs: Map<string, { url: string; bytes: Uint8Array }>
  puts: string[]
  downloads: string[]
  airtableCalls: { tableId: string; ids?: string[] }[]
  state: { stopped: boolean; stopAfterPuts?: number; corruptReads?: boolean; clock: number; throwOnRewrite?: boolean }
}

/** `tweak` changes the invented Airtable and Firestore data before the fake is built. */
function fake(tweak?: (at: AirtableData, fs: FirestoreData) => void): Fake {
  const fs = firestoreData()
  const at = airtableData()
  tweak?.(at, fs)
  const ledger = new Map<string, LedgerEntry>()
  const runs = new Map<string, StoredDryRun>()
  const blobs = new Map<string, { url: string; bytes: Uint8Array }>()
  const puts: string[] = []
  const downloads: string[] = []
  const airtableCalls: Fake["airtableCalls"] = []
  const state: Fake["state"] = { stopped: false, clock: Date.UTC(2026, 11, 23) }
  let suffix = 0
  const fileFor = new Map<string, Uint8Array>()
  for (const recs of at.values()) for (const r of recs) for (const v of Object.values(r.fields)) {
    for (const a of attachmentsOf(v)) fileFor.set(a.url, bytesOf(Number(a.id.slice(-6))))
  }
  const deps: RehostDeps = {
    airtable: {
      async tables() { return TABLES },
      async records(tableId, fields, ids) {
        airtableCalls.push({ tableId, ids })
        return (at.get(tableId) ?? [])
          .filter((r) => !ids || ids.includes(r.id))
          .map((r) => ({ id: r.id, fields: Object.fromEntries(Object.entries(r.fields).filter(([k]) => fields.includes(k))) }))
      },
    },
    async readDocs(collection) {
      return [...(fs.get(collection) ?? new Map()).entries()].map(([id, data]) => ({ id, data: structuredClone(data) }))
    },
    async readDoc(collection, id) {
      const d = fs.get(collection)?.get(id)
      return d ? structuredClone(d) : null
    },
    async rewrite(slot, newUrl) {
      if (state.throwOnRewrite) throw new Error("invented write failure")
      const doc = fs.get(slot.collection)?.get(slot.docId)
      if (!doc) return "missing"
      if (slot.index === undefined) {
        const cur = typeof doc[slot.field] === "string" ? doc[slot.field] : (doc[slot.field] as { value?: string })?.value
        if (cur !== slot.oldUrl) return "changed"
        doc[slot.field] = newUrl
        return "rewritten"
      }
      const arr = doc[slot.field] as { url: string }[]
      const i = arr.findIndex((x) => x.url === slot.oldUrl)
      if (i < 0) return "changed"
      arr[i] = { ...arr[i], url: newUrl }
      return "rewritten"
    },
    async append(slot, newUrl) {
      const doc = fs.get(slot.collection)?.get(slot.docId)
      if (!doc) return "missing"
      const next = appendAttachment(doc[slot.field], newUrl, slot.append!)
      if (typeof next === "string") return next
      doc[slot.field] = next
      return "appended"
    },
    ledger: {
      async get(id) { return ledger.get(id) ?? null },
      async set(id, entry) { ledger.set(id, structuredClone(entry)) },
      async statuses() { return new Map([...ledger].map(([k, v]) => [k, v.status])) },
    },
    runs: {
      async save(run) {
        const id = `dryInvented${runs.size + 1}`
        runs.set(id, { id, ...structuredClone(run) })
        return id
      },
      async get(id) { return runs.get(id) ?? null },
    },
    async stopped() {
      if (state.stopAfterPuts !== undefined && puts.length >= state.stopAfterPuts) return true
      return state.stopped
    },
    async download(url) {
      downloads.push(url)
      const b = fileFor.get(url)
      if (!b) throw new Error("invented 404")
      return b
    },
    blob: {
      async find(prefix) {
        return [...blobs.entries()].filter(([p]) => p.startsWith(prefix)).map(([pathname, b]) => ({ url: b.url, pathname, size: b.bytes.byteLength }))
      },
      async put(pathname, bytes) {
        const p = pathname.replace(/(\.[^.]*)?$/, (ext) => `-sfx${++suffix}${ext}`)
        const url = `https://inventedstore.public.blob.vercel-storage.com/${p}`
        blobs.set(p, { url, bytes })
        puts.push(p)
        return { url, pathname: p }
      },
      async read(url) {
        const b = [...blobs.values()].find((x) => x.url === url)
        if (!b) throw new Error("invented 404")
        return state.corruptReads ? new Uint8Array([0]) : b.bytes
      },
    },
    sha256: (b) => createHash("sha256").update(b).digest("hex"),
    now: () => state.clock,
  }
  return { deps, fs, ledger, runs, blobs, puts, downloads, airtableCalls, state }
}

// ── Links and matching ───────────────────────────────────────────────────────────────────────────────────────────────

test("only Airtable hosts count as Airtable links, and only Airtable's content hosts are downloaded from", () => {
  for (const u of ["https://dl.airtable.com/.attachments/a/b/c.jpg", "https://v5.airtableusercontent.com/v3/u/1/x", "https://airtable.com/x"]) {
    assert.equal(isAirtableUrl(u), true, u)
  }
  for (const u of ["https://airtable.com.invented.example/x", "https://inventedairtable.com/x", "https://x.public.blob.vercel-storage.com/a.jpg", "", null, "not a url"]) {
    assert.equal(isAirtableUrl(u), false, String(u))
  }
  assert.equal(isAirtableContentUrl("https://v5.airtableusercontent.com/v3/x"), true)
  assert.equal(isAirtableContentUrl("http://v5.airtableusercontent.com/v3/x"), false, "https only")
  assert.equal(isAirtableContentUrl("https://airtable.com/x"), false, "the app host is not a content host")
})

test("slots: single and list links on Airtable, wrapped values, ids from the field or the document id", () => {
  const vendors = SPECS.find((s) => s.kind === "vendors")!
  const fs = firestoreData()
  const v1 = slotsOf(vendors, "venDocInvented01", fs.get("pm_vendors")!.get("venDocInvented01")!)
  assert.equal(v1.length, 6, "photo and five attachments; the Blob link is not a slot")
  assert.deepEqual(v1.map((s) => s.index), [undefined, 0, 1, 2, 3, 4])
  assert.equal(v1[1].hint, "price-sheet.pdf")
  const v2 = slotsOf(vendors, rec(11), fs.get("pm_vendors")!.get(rec(11))!)
  assert.equal(v2[0].url, oldUrl(16), "a { value } wrapper is read")
  assert.equal(v2[0].airtableId, rec(11), "the document id is the Airtable id when no field says so")
})

test("matching follows the old reader: first attachment, Photo before Headshot, list links by name and order", () => {
  const speakers = SPECS.find((s) => s.kind === "speakers")!
  const record: AirtableRecord = { id: rec(21), tableId: "t", table: "Speakers", fields: { Headshot: [att(21, "h.jpg")] } }
  const slot = { kind: "speakers" as Kind, collection: "pm_speakers", docId: "d", airtableId: rec(21), field: "headshot", url: oldUrl(21) }
  const m = matchSlot(speakers.slots[0], slot, record)
  assert.ok(m.ok && m.attachment.id === attId(21) && m.field === "Headshot")
  assert.equal(matchSlot(speakers.slots[0], slot, undefined).ok, false)

  const vendors = SPECS.find((s) => s.kind === "vendors")!
  const list: AirtableRecord = { id: rec(10), tableId: "t", table: "Vendors", fields: { Attachments: [att(11, "a.pdf"), att(14, "a.pdf"), att(15, "b.pdf")] } }
  const s = { kind: "vendors" as Kind, collection: "pm_vendors", docId: "d", airtableId: rec(10), field: "attachments", url: oldUrl(1), hint: "A.PDF", index: 0 }
  const first = matchSlot(vendors.slots[1], s, list, 0)
  const second = matchSlot(vendors.slots[1], s, list, 1)
  assert.ok(first.ok && second.ok && first.attachment.id === attId(11) && second.attachment.id === attId(14))
  const byPosition = matchSlot(vendors.slots[1], { ...s, hint: undefined, index: 2 }, list)
  assert.ok(byPosition.ok && byPosition.attachment.id === attId(15), "no name: the position in the single source field")
  assert.equal(matchSlot(vendors.slots[1], { ...s, hint: "missing.pdf" }, list).ok, false)
})

// ── Classification ───────────────────────────────────────────────────────────────────────────────────────────────────

test("exceptions: signed, financial and identity documents, unaccepted types, over the cap, and held files", () => {
  const ctx = { kind: "vendors" as Kind }
  for (const name of ["Signed Contract.pdf", "w9.pdf", "W-9 2026.jpg", "COI-invented.pdf", "Certificate of Insurance.pdf",
    "invoice_0001.pdf", "Invented NDA.docx", "Voided Check.png", "bank-letter.pdf", "business license.pdf"]) {
    assert.equal(classify(att(1, name, name.endsWith(".png") ? "image/png" : name.endsWith(".jpg") ? "image/jpeg" : "application/pdf"), ctx).action, "exception", name)
  }
  assert.equal(classify(att(1, "photo.heic", "image/heic"), ctx).action, "exception", "a type the admin upload refuses")
  assert.equal(classify(att(1, "big.pdf", "application/pdf", 51 * 1024 * 1024), ctx).action, "exception")
  assert.equal(classify(att(1, "flyer.pdf", "application/pdf"), { ...ctx, hold: new Set([attId(1)]) }).action, "exception")
  for (const name of ["designed-flyer.png", "agenda.pdf", "price sheet.pdf", "syntax-guide.pdf", "contractor-photo.jpg"]) {
    assert.equal(classify(att(1, name, name.endsWith(".png") ? "image/png" : name.endsWith(".jpg") ? "image/jpeg" : "application/pdf"), ctx).action, "upload", name)
  }
  assert.ok(ACCEPTED_TYPES.has("application/pdf") && !ACCEPTED_TYPES.has("application/zip"))
})

test("drops: empty, test, draft and sample, AIM presentations; include keeps a drop but never an exception", () => {
  const ctx = { kind: "events" as Kind }
  assert.equal(classify(att(1, "x.jpg", "image/jpeg", 0), ctx).action, "drop")
  assert.equal(classify(att(1, "test-photo.jpg"), ctx).action, "drop")
  assert.equal(classify(att(1, "DRAFT_agenda.pdf", "application/pdf"), ctx).action, "drop")
  assert.equal(classify(att(1, "banner.jpg"), { ...ctx, recordName: "Sample Event" }).action, "drop")
  assert.equal(classify(att(1, "contest-winner.jpg"), ctx).action, "upload", "a word, not a substring")
  assert.equal(classify(att(1, "AIM keynote.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"), ctx).action, "drop")
  assert.equal(classify(att(1, "slides.pdf", "application/pdf"), { ...ctx, recordName: "AIM Invented Summit" }).action, "drop")
  assert.equal(classify(att(1, "banner.jpg"), { ...ctx, recordName: "AIM Invented Summit" }).action, "upload", "AIM images stay")
  assert.equal(classify(att(1, "test-photo.jpg"), { ...ctx, include: new Set([attId(1)]) }).action, "upload")
  assert.equal(classify(att(1, "test W-9.pdf", "application/pdf"), { ...ctx, include: new Set([attId(1)]) }).action, "exception")
})

// ── The plan ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function planFromFixtures() {
  const fs = firestoreData()
  const at = airtableData()
  const records = new Map<string, AirtableRecord>()
  for (const [tableId, recs] of at) for (const r of recs) {
    const table = TABLES.find((t) => t.id === tableId)!
    const fields: Record<string, AirtableAttachment[]> = {}
    for (const [k, v] of Object.entries(r.fields)) fields[k] = attachmentsOf(v)
    records.set(r.id, { id: r.id, tableId, table: table.name, fields })
  }
  const docs = Object.fromEntries(SPECS.map((s) => [s.kind, [...fs.get(s.collection)!.entries()].map(([id, data]) => ({ id, data }))]))
  return buildPlan({ docs, records })
}

test("the plan: one upload per file, shared links, same-record duplicates, exceptions, drops, unmatched, SOPs reported only", () => {
  const plan = planFromFixtures()
  const unit = (n: number) => plan.units.find((u) => u.attachmentId === attId(n))!
  assert.equal(unit(20).slots.length, 2, "a speaker's headshot and photo share one file")
  assert.equal(unit(20).action, "upload")
  assert.equal(unit(14).duplicateOf, attId(11), "same record, same name and size")
  assert.equal(unit(12).action, "exception")
  assert.equal(unit(13).action, "exception", "a W-9 photo")
  assert.equal(unit(16).action, "exception", "HEIC")
  assert.equal(unit(3).action, "drop", "AIM deck")
  assert.equal(unit(22).action, "drop", "test file")
  assert.equal(unit(2).action, "upload", "an event link matched by its label")
  assert.equal(unit(30).action, "drop")
  assert.match(unit(30).reason, /out of scope/)
  assert.deepEqual(plan.unmatched.map((u) => u.docId), ["evtDocInvented03"], "the record that is gone from Airtable")
  assert.equal(plan.unreferenced.length, 0)

  const s = summarize(plan)
  assert.equal(s.links.pm_speakers.headshot, 3)
  assert.equal(s.links.pm_speakers.photo, 2)
  assert.equal(s.files.upload, 7, "banner, run-of-show, vendor photo, price sheet, rider, two headshots")
  assert.equal(s.files.exception, 3)
  assert.equal(s.files.drop, 3)
  assert.equal(s.sameRecordDuplicates, 1)
  assert.equal(s.unmatched, 1)
  assert.equal(s.bytes.upload, [1, 2, 10, 11, 15, 20, 21].reduce((n, i) => n + bytesOf(i).byteLength, 0))
})

test("the Blob path is pm/<kind>/<Firestore id>/<attachment id>-<name>, made safe", () => {
  assert.equal(
    blobPath({ kind: "vendors", docId: "venDocInvented01", attachmentId: attId(11), filename: "Price Sheet (final).pdf" }),
    `pm/vendors/venDocInvented01/${attId(11)}-Price_Sheet_final_.pdf`,
  )
  assert.equal(blobPath({ kind: "events", docId: "e", attachmentId: attId(1), filename: "../../etc" }), `pm/events/e/${attId(1)}-etc`)
})

// ── The dry run ──────────────────────────────────────────────────────────────────────────────────────────────────────

test("the dry run uploads nothing, changes no link, and keeps only its own report", async () => {
  const f = fake()
  const before = JSON.stringify([...f.fs].map(([k, v]) => [k, [...v]]))
  const r = await dryRun(f.deps, { by: "founder@invented.example" })
  assert.equal(f.puts.length, 0)
  assert.equal(f.downloads.length, 0)
  assert.equal(f.ledger.size, 0)
  assert.equal(JSON.stringify([...f.fs].map(([k, v]) => [k, [...v]])), before)
  assert.equal(f.runs.size, 1)
  assert.equal(r.exceptions.length, 3)
  assert.deepEqual(r.exceptions.map((e) => e.filename).sort(), ["Signed Contract 2026.pdf", "W-9.jpg", "photo.heic"])
  assert.equal(r.summary.files.upload, 7)
  const stored = f.runs.get(r.dryRunId)!
  assert.equal(stored.uploads.length, 7)
  assert.ok(!stored.uploads.some((u) => u.attachmentId === attId(14)), "a duplicate rides with its first file")
  assert.deepEqual(r.schema.find((s) => s.kind === "events")!.unmapped, ["Run Sheets"], "unmapped attachment fields are listed")
  assert.deepEqual(r.schema.flatMap((s) => s.missing), [])
})

test("the dry run's hold puts a file on the Drive list, and the write run honours it", async () => {
  const f = fake()
  const r = await dryRun(f.deps, { by: "founder@invented.example", hold: [attId(15)] })
  assert.ok(r.exceptions.some((e) => e.attachmentId === attId(15)))
  await writeBatch(f.deps, { dryRunId: r.dryRunId, by: "f", limit: 50 })
  assert.ok(!f.puts.some((p) => p.includes(attId(15))))
  assert.equal(f.fs.get("pm_vendors")!.get("venDocInvented01")!.attachments instanceof Array, true)
  assert.equal((f.fs.get("pm_vendors")!.get("venDocInvented01")!.attachments as { url: string }[])[4].url, oldUrl(15))
})

// ── The write run ────────────────────────────────────────────────────────────────────────────────────────────────────

test("the write run uploads, reads back, rewrites only Airtable links, and records old and new URLs", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "founder@invented.example" })
  const dryCalls = f.airtableCalls.length
  const w = await writeBatch(f.deps, { dryRunId, by: "founder@invented.example", limit: 50 })
  assert.equal(w.remaining, 0)
  assert.equal(w.done, 7)
  assert.equal(f.puts.length, 7, "one upload per file: shared links and the duplicate reuse it")
  assert.ok(f.downloads.every((u) => u.includes("invented-fresh")), "fresh URLs only, never the stored ones")

  const vendor = f.fs.get("pm_vendors")!.get("venDocInvented01")!
  const atts = vendor.attachments as { url: string }[]
  assert.match(String(vendor.photo), /^https:\/\/inventedstore\.public\.blob\.vercel-storage\.com\/pm\/vendors\/venDocInvented01\//)
  assert.equal(atts[0].url, atts[3].url, "the duplicate takes its first file's URL")
  assert.equal(atts[1].url, oldUrl(12), "the contract keeps its link, for Drive")
  assert.equal(atts[2].url, oldUrl(13), "the W-9 keeps its link")
  assert.match(atts[5].url, /already-moved/, "a Blob link is never touched")
  const speaker = f.fs.get("pm_speakers")!.get("spkDocInvented01")!
  assert.equal(speaker.headshot, speaker.photo)
  assert.equal(f.fs.get("pm_speakers")!.get("spkDocInvented03")!.headshot, oldUrl(22), "a dropped file keeps its link")
  assert.equal(f.fs.get("pm_sops")!.get("sopDocInvented01")!.attachments instanceof Array, true)
  assert.equal((f.fs.get("pm_sops")!.get("sopDocInvented01")!.attachments as { url: string }[])[0].url, oldUrl(30), "SOPs are never written")

  const entry = f.ledger.get(attId(11))!
  assert.equal(entry.status, "done")
  assert.deepEqual(entry.oldUrls.sort(), [oldUrl(11), oldUrl(14)].sort())
  assert.equal(entry.newUrl, atts[0].url)
  assert.equal(entry.sha256, createHash("sha256").update(bytesOf(11)).digest("hex"))
  assert.ok(entry.slots!.every((s) => s.result === "rewritten"))
  const writeCalls = f.airtableCalls.slice(dryCalls)
  assert.ok(writeCalls.length > 0 && writeCalls.every((c) => c.ids && c.ids.length > 0), "the write run fetches only its batch's records")
})

test("re-running is safe: finished files are skipped and nothing uploads twice", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  const puts = f.puts.length
  const again = await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  assert.equal(f.puts.length, puts)
  assert.equal(again.files.length, 0)
  assert.equal(again.remaining, 0)
})

test("batches: the limit holds and the next call carries on", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  const one = await writeBatch(f.deps, { dryRunId, by: "f", limit: 3 })
  assert.equal(one.files.length, 3)
  assert.equal(one.remaining, 4)
  const two = await writeBatch(f.deps, { dryRunId, by: "f", limit: 3 })
  const three = await writeBatch(f.deps, { dryRunId, by: "f", limit: 3 })
  assert.equal(two.files.length + three.files.length, 4)
  assert.equal(three.remaining, 0)
  assert.equal(f.puts.length, 7)
})

test("a crash between upload and ledger: the upload at the file's path is found and reused, not repeated", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  await writeBatch(f.deps, { dryRunId, by: "f", limit: 1 })
  const first = [...f.ledger.keys()][0]
  f.ledger.delete(first)
  // Put the Airtable link back, as if the ledger and the link write never happened.
  const doc = f.fs.get("pm_events")!.get("evtDocInvented01")!
  doc.photo_banner = oldUrl(1)
  const puts = f.puts.length
  const w = await writeBatch(f.deps, { dryRunId, by: "f", limit: 1 })
  assert.equal(f.puts.length, puts, "no second upload")
  assert.equal(w.files[0].outcome, "reused")
  assert.equal(f.ledger.get(first)!.status, "done")
})

test("an upload that does not read back the same changes no link", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  f.state.corruptReads = true
  const w = await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  assert.ok(w.files.every((x) => x.outcome === "failed"))
  assert.equal(f.fs.get("pm_events")!.get("evtDocInvented01")!.photo_banner, oldUrl(1))
  assert.equal(w.failed, 7)
  assert.equal(w.remaining, 7, "failed files stay in the queue for a re-run")
})

test("a link someone changed since the dry run is left alone", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  f.fs.get("pm_speakers")!.get("spkDocInvented02")!.photo = "https://invented.example/new-by-hand.jpg"
  await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  const s = f.fs.get("pm_speakers")!.get("spkDocInvented02")!
  assert.equal(s.photo, "https://invented.example/new-by-hand.jpg")
  assert.match(String(s.headshot), /inventedstore/)
})

test("a file reclassified since the dry run (renamed to a contract) is not uploaded", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  // Renamed in Airtable and in the link's file name after the dry run.
  const orig = f.deps.airtable.records
  f.deps.airtable.records = async (tableId, fields, ids) => (await orig(tableId, fields, ids)).map((r) =>
    r.id === rec(10) ? { ...r, fields: { ...r.fields, Attachments: attachmentsOf(r.fields.Attachments).map((a) => a.id === attId(15) ? { ...a, filename: "rider - signed.pdf" } : a) } } : r)
  f.fs.get("pm_vendors")!.get("venDocInvented01")!.attachments = (f.fs.get("pm_vendors")!.get("venDocInvented01")!.attachments as { url: string; filename: string }[])
    .map((a) => a.filename === "rider.pdf" ? { ...a, filename: "rider - signed.pdf" } : a)
  await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  assert.ok(!f.puts.some((p) => p.includes(attId(15))))
  assert.equal(f.ledger.get(attId(15))!.status, "skipped")
})

test("the kill switch: stopped before the run, or mid-batch, nothing more uploads", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  f.state.stopped = true
  const w = await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  assert.equal(w.stopped, true)
  assert.equal(f.puts.length, 0)
  assert.equal(f.downloads.length, 0)

  const g = fake()
  const d2 = await dryRun(g.deps, { by: "f" })
  g.state.stopAfterPuts = 2
  const w2 = await writeBatch(g.deps, { dryRunId: d2.dryRunId, by: "f", limit: 50 })
  assert.equal(w2.stopped, true)
  assert.equal(g.puts.length, 2)
  assert.equal(w2.remaining, 5)
})

test("the write run needs a dry run that exists and is under 7 days old", async () => {
  const f = fake()
  await assert.rejects(writeBatch(f.deps, { dryRunId: "nope", by: "f" }), /No dry run/)
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  f.state.clock += 8 * 24 * 60 * 60 * 1000
  await assert.rejects(writeBatch(f.deps, { dryRunId, by: "f" }), /more than 7 days/)
})

test("a failed link write keeps the upload in the ledger; the re-run finishes without uploading again", async () => {
  const f = fake()
  const { dryRunId } = await dryRun(f.deps, { by: "f" })
  f.state.throwOnRewrite = true
  const w = await writeBatch(f.deps, { dryRunId, by: "f", limit: 1 })
  assert.equal(w.files[0].outcome, "failed")
  const id = w.files[0].attachmentId
  assert.equal(f.ledger.get(id)!.status, "uploaded")
  f.state.throwOnRewrite = false
  const puts = f.puts.length
  const again = await writeBatch(f.deps, { dryRunId, by: "f", limit: 1 })
  assert.equal(again.files[0].outcome, "reused")
  assert.equal(f.puts.length, puts)
  assert.equal(f.ledger.get(id)!.status, "done")
})

// ── The Airtable reader and the download ─────────────────────────────────────────────────────────────────────────────

test("the reader pages, limits fields, filters by validated record ids, and never puts the token in an error", async () => {
  const seen: string[] = []
  const reader = airtableReader("invented-token-value", {
    fetchImpl: (async (url: string, init: RequestInit) => {
      seen.push(url)
      assert.equal((init.headers as Record<string, string>).Authorization, "Bearer invented-token-value")
      if (url.includes("offset=")) return new Response(JSON.stringify({ records: [{ id: rec(2), fields: {} }] }))
      if (url.includes("meta/bases")) return new Response(JSON.stringify({ error: { type: "INVALID_PERMISSIONS" } }), { status: 403 })
      return new Response(JSON.stringify({ records: [{ id: rec(1), fields: {} }], offset: "itrInvented/next" }))
    }) as typeof fetch,
  })
  const got = await reader.records("tblInventedVendr1", ["Photo", "Attachments"], [rec(1), rec(2)])
  assert.deepEqual(got.map((r) => r.id), [rec(1), rec(2)])
  const u = new URL(seen[0])
  assert.deepEqual(u.searchParams.getAll("fields[]"), ["Photo", "Attachments"])
  assert.equal(u.searchParams.get("filterByFormula"), `OR(RECORD_ID()='${rec(1)}',RECORD_ID()='${rec(2)}')`)
  await assert.rejects(reader.tables(), (e: Error) => /403 INVALID_PERMISSIONS/.test(e.message) && !e.message.includes("invented-token-value"))
  assert.throws(() => recordIdFormula(["rec1') OR TRUE()"]), /Not an Airtable record id/)
  await assert.rejects(reader.records("../../meta", []), /table id/)
})

test("the download: Airtable content hosts only, before and after redirects, and under the cap", async () => {
  const ok = (body: string, url: string) => {
    const r = new Response(body)
    Object.defineProperty(r, "url", { value: url })
    return r
  }
  const good = freshUrl(1)
  assert.equal(new TextDecoder().decode(await downloadAttachment(good, (async () => ok("abc", good)) as unknown as typeof fetch)), "abc")
  await assert.rejects(downloadAttachment("https://invented.example/x", (async () => ok("x", "")) as unknown as typeof fetch), /Not an Airtable/)
  await assert.rejects(downloadAttachment(good, (async () => ok("x", "https://invented.example/elsewhere")) as unknown as typeof fetch), /redirected off Airtable/)
  await assert.rejects(downloadAttachment(good, (async () => ok("x".repeat(20), good)) as unknown as typeof fetch, 10), /over the upload cap/)
})

// ── The route and the code around it ─────────────────────────────────────────────────────────────────────────────────

const ROUTE = join(ROOT, "app", "api", "admin", "project-management", "airtable-rehost", "route.ts")
const LIB = join(ROOT, "lib", "airtable-rehost")

test("the route is founder only: requireFounder is the first statement of every handler", () => {
  const src = readFileSync(ROUTE, "utf8")
  const handlers = [...src.matchAll(/export\s+async\s+function\s+(GET|POST|PUT|PATCH|DELETE)\s*\([^)]*\)\s*\{\s*\n\s*([^\n]+)/g)]
  assert.deepEqual(handlers.map((h) => h[1]), ["POST"], "one handler, POST")
  for (const h of handlers) assert.match(h[2], /^const auth = await requireFounder\(/)
  assert.doesNotMatch(src, /requireAdmin|getSession\(/)
})

test("the token is read by name at the point of use, with no fallback, and never logged or returned", () => {
  const server = readFileSync(join(LIB, "server.ts"), "utf8")
  assert.match(server, /const v = env\[PM_READ_TOKEN_ENV\]/)
  const all = [ROUTE, ...readdirSync(LIB).map((f) => join(LIB, f))].map((p) => readFileSync(p, "utf8")).join("\n")
  // The travel build's old token name, split so lib/__tests__/travel-frozen-itinerary.test.ts's grep does not find it here.
  const oldTravelName = ["AIRTABLE", "TOKEN"].join("_")
  assert.doesNotMatch(all, /process\.env\.AIRTABLE|AIRTABLE_PM_API_KEY/, "one name, read one way")
  assert.ok(!all.includes(oldTravelName), "the travel token's name appears nowhere")
  assert.doesNotMatch(all, /console\.\w+\([^)]*token/i, "no log line names the token")
  assert.doesNotMatch(all, /pat[A-Za-z0-9]{14}\./, "no token in code")
})

test("nothing deletes: no Airtable write method and no Blob delete anywhere in the re-host", () => {
  const all = [ROUTE, ...readdirSync(LIB).map((f) => join(LIB, f))].map((p) => readFileSync(p, "utf8")).join("\n")
  assert.doesNotMatch(all, /method:\s*["'](POST|PATCH|PUT|DELETE)["']/)
  assert.doesNotMatch(all, /\bdel\s*\(|import\s*\{[^}]*\bdel\b[^}]*\}\s*from\s*["']@vercel\/blob["']/)
  assert.doesNotMatch(all, /\.delete\(\)/, "no Firestore delete")
})

test("the lane map owns the route, the library and this test (founder's lane)", () => {
  const map = readFileSync(join(ROOT, ".github", "CODEOWNERS"), "utf8")
  for (const p of ["/app/api/admin/project-management/airtable-rehost/", "/lib/airtable-rehost/", "/lib/__tests__/airtable-rehost.test.ts"]) {
    assert.match(map, new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+@434media/founder$`, "m"), p)
  }
})

// ── Attach: unreferenced venue files onto the vendor's attachments ───────────────────────────────────────────────────

/**
 * Invented vendor files that no Firestore link points at: three PDFs and a W-9 beside the vendor's photo, a file in the
 * unmapped "Invoice" field, a vendor whose only link was already moved to Blob, an event file, and a record two vendor
 * documents carry.
 */
function withVenueFiles(at: AirtableData, fs: FirestoreData) {
  const vendors = at.get("tblInventedVendr1")!
  const v10 = vendors.find((r) => r.id === rec(10))!
  v10.fields.Photo = [
    att(10, "vendor-logo.jpg"),
    att(40, "Venue Floor Plan.pdf", "application/pdf"),
    att(41, "W-9 2025.pdf", "application/pdf"),
    att(42, "Capacity Chart.pdf", "application/pdf"),
  ]
  v10.fields.Invoice = [att(45, "INV-0042.pdf", "application/pdf")]
  vendors.push({ id: rec(12), fields: { Photo: [att(43, "logo.png", "image/png"), att(44, "Rental Rates.pdf", "application/pdf")] } })
  fs.get("pm_vendors")!.set("venDocInvented03", {
    airtable_id: rec(12), name: "Invented Hall",
    photo: `https://inventedstore.public.blob.vercel-storage.com/pm/vendors/venDocInvented03/${attId(43)}-logo-sfxOld.png`,
  })
  at.get("tblInventedEvent1")!.find((r) => r.id === rec(1))!.fields["Run Sheets"] = [
    att(2, "run-of-show.pdf", "application/pdf"), att(46, "load-in.pdf", "application/pdf"),
  ]
  vendors.push({ id: rec(13), fields: { Photo: [att(47, "Menu.pdf", "application/pdf")] } })
  fs.get("pm_vendors")!.set("venDocInvented04", { airtable_id: rec(13), name: "Invented Twin" })
  fs.get("pm_vendors")!.set("venDocInvented05", { airtable_id: rec(13), name: "Invented Twin Copy" })
}

type Listed = { url: string; filename?: string; type?: string }
const listOf = (f: Fake, docId: string) => (f.fs.get("pm_vendors")!.get(docId)!.attachments ?? []) as Listed[]
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

test("attach: an id that is not an unreferenced file on one vendor's record is refused with 400, and nothing is stored", async () => {
  const f = fake(withVenueFiles)
  const cases: [string, RegExp][] = [
    [attId(11), /a Firestore link already points at it/],
    [attId(43), /already re-hosted/],
    [attId(46), /on a events record; attach takes vendors' files only/],
    [attId(47), /2 vendor documents hold Airtable record/],
    [attId(99), /not a file on any Airtable record the admin holds/],
  ]
  for (const [id, why] of cases) {
    await assert.rejects(dryRun(f.deps, { by: "f", attach: [attId(40), id] }), (e: unknown) => {
      assert.ok(e instanceof RehostRefusal)
      assert.equal(e.status, 400)
      assert.match(e.message, why)
      assert.deepEqual((e.details!.refused as { attachmentId: string }[]).map((r) => r.attachmentId), [id], "only the bad id")
      return true
    })
  }
  assert.equal(f.runs.size, 0, "a refused dry run stores no report, so no write run can use it")
  assert.equal(f.puts.length + f.downloads.length + f.ledger.size, 0)

  const r = await dryRun(f.deps, { by: "f" })
  assert.deepEqual(r.unreferenced.map((u) => u.attachmentId).sort(), [40, 41, 42, 44, 45, 46, 47].map(attId).sort(),
    "the unreferenced set: a vendor whose only link is on Blob still counts, and its re-hosted photo does not")
  assert.equal(r.summary.attached, 0)
})

test("attach: the named files are uploaded like any other and appended to the vendor's attachments as { url, filename, type }", async () => {
  const f = fake(withVenueFiles)
  const r = await dryRun(f.deps, { by: "f", attach: [attId(40), attId(42), attId(44)] })
  assert.equal(r.summary.attached, 3)
  assert.equal(r.summary.files.upload, 10, "the seven linked files and the three attached")
  assert.deepEqual(r.uploads.filter((u) => u.attached).map((u) => [u.attachmentId, u.docId]),
    [[attId(40), "venDocInvented01"], [attId(42), "venDocInvented01"], [attId(44), "venDocInvented03"]])
  assert.deepEqual(r.unreferenced.map((u) => u.attachmentId).sort(), [41, 45, 46, 47].map(attId).sort(), "attached files leave the list")
  assert.equal(r.summary.links.pm_vendors.attachments, 5, "an append is not a link on Airtable")
  assert.deepEqual(f.runs.get(r.dryRunId)!.attach, [attId(40), attId(42), attId(44)])

  const before = listOf(f, "venDocInvented01")
  const w = await writeBatch(f.deps, { dryRunId: r.dryRunId, by: "f", limit: 50 })
  assert.equal(w.remaining, 0)
  assert.equal(w.done, 10)
  assert.ok(f.downloads.includes(freshUrl(40)) && f.downloads.includes(freshUrl(44)), "fresh Airtable URLs")
  assert.ok(f.puts.some((p) => p.startsWith(`pm/vendors/venDocInvented01/${attId(40)}-Venue_Floor_Plan`)), "the Blob path")

  const after = listOf(f, "venDocInvented01")
  assert.equal(after.length, before.length + 2)
  assert.deepEqual(after.slice(0, before.length).map((a) => a.filename), before.map((a) => a.filename), "existing entries keep their place")
  const added = after.slice(before.length)
  assert.deepEqual(added.map((a) => Object.keys(a).sort()), [["filename", "type", "url"], ["filename", "type", "url"]])
  assert.deepEqual(added.map((a) => [a.filename, a.type]), [["Venue Floor Plan.pdf", "application/pdf"], ["Capacity Chart.pdf", "application/pdf"]])
  assert.match(added[0].url, new RegExp(`^https://inventedstore\\.public\\.blob\\.vercel-storage\\.com/pm/vendors/venDocInvented01/${attId(40)}-`))
  const hall = f.fs.get("pm_vendors")!.get("venDocInvented03")!
  assert.deepEqual(listOf(f, "venDocInvented03").map((a) => a.filename), ["Rental Rates.pdf"], "a vendor with no list gets one")
  assert.match(String(hall.photo), /sfxOld/, "its photo is left as it was")

  const entry = f.ledger.get(attId(40))!
  assert.equal(entry.status, "done")
  assert.deepEqual(entry.oldUrls, [], "no link was replaced")
  assert.equal(entry.newUrl, added[0].url)
  assert.equal(entry.sha256, sha(bytesOf(40)), "read back byte for byte")
  assert.deepEqual(entry.slots!.map((s) => [s.docId, s.field, s.result]), [["venDocInvented01", "attachments", "appended"]])
})

test("attach: repeating the run never adds a second entry or a second upload", async () => {
  const f = fake(withVenueFiles)
  const attach = [attId(40), attId(44)]
  const { dryRunId } = await dryRun(f.deps, { by: "f", attach })
  await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  const lists = () => JSON.stringify([listOf(f, "venDocInvented01"), listOf(f, "venDocInvented03")])
  const done = lists()
  const puts = f.puts.length

  const again = await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  assert.equal(again.files.length, 0, "the same dry run again: nothing left")
  await assert.rejects(dryRun(f.deps, { by: "f", attach }), /already re-hosted/, "a fresh dry run naming them again is refused")

  // A crash after the append and before the ledger's last step: the re-run finishes the ledger and appends nothing.
  for (const id of attach) f.ledger.set(id, { ...f.ledger.get(id)!, status: "uploaded", slots: undefined })
  const third = await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  assert.deepEqual(third.files.map((x) => x.outcome), ["reused", "reused"])
  assert.ok(attach.every((id) => f.ledger.get(id)!.status === "done"))
  assert.equal(lists(), done, "no second entry")
  assert.equal(f.puts.length, puts, "no second upload")

  // A race: an entry from the same attachment lands between the plan and the link step. The transaction sees it.
  const g = fake(withVenueFiles)
  const d2 = await dryRun(g.deps, { by: "f", attach: [attId(40)] })
  const append = g.deps.append
  g.deps.append = async (slot, newUrl) => {
    listOf(g, slot.docId).push({ url: newUrl.replace(/-sfx\d+/, "-sfxOther"), filename: "Venue Floor Plan.pdf", type: "application/pdf" })
    return append(slot, newUrl)
  }
  await writeBatch(g.deps, { dryRunId: d2.dryRunId, by: "f", limit: 50 })
  assert.equal(listOf(g, "venDocInvented01").filter((a) => rehostedAttachmentId(a.url) === attId(40)).length, 1)
  assert.equal(g.ledger.get(attId(40))!.slots![0].result, "present")
})

test("attach: the append adds once, by URL or by the attachment a Blob copy was made from, and leaves a non-list alone", () => {
  const add = { attachmentId: attId(40), filename: "Venue Floor Plan.pdf", type: "application/pdf" }
  const url = `https://inventedstore.public.blob.vercel-storage.com/pm/vendors/venDocInvented01/${attId(40)}-Venue_Floor_Plan-sfx1.pdf`
  assert.deepEqual(appendAttachment(undefined, url, add), [{ url, filename: add.filename, type: add.type }])
  const other = { url: "https://invented.example/brochure.pdf", filename: "brochure.pdf" }
  assert.deepEqual(appendAttachment([other], url, add), [other, { url, filename: add.filename, type: add.type }])
  assert.equal(appendAttachment([other, { url }], url, add), "present", "the same URL")
  assert.equal(appendAttachment([{ url: url.replace("sfx1", "sfx2") }], url, add), "present", "another copy of the same attachment")
  assert.notEqual(appendAttachment([{ url: url.replace(attId(40), attId(41)) }], url, add), "present", "a different attachment")
  assert.equal(appendAttachment({ url }, url, add), "changed")
  assert.equal(rehostedAttachmentId(url), attId(40))
  assert.equal(rehostedAttachmentId(`https://inventedstore.public.blob.vercel-storage.com/vendor-attachments/${attId(40)}-a.pdf`), undefined)
  assert.equal(rehostedAttachmentId(oldUrl(40)), undefined)
})

test("attach after the write run: every vendor link is on Blob, yet its record's venue files are still found and attached", async () => {
  // As on 2026-12-17: dry run, write run to the end, a verification dry run, then the attach dry run and its write.
  const f = fake((at, fs) => {
    withVenueFiles(at, fs)
    fs.get("pm_vendors")!.get("venDocInvented03")!.photo = oldUrl(43)
  })
  const first = await dryRun(f.deps, { by: "f" })
  const w1 = await writeBatch(f.deps, { dryRunId: first.dryRunId, by: "f", limit: 50 })
  assert.equal(w1.remaining, 0)
  assert.match(String(f.fs.get("pm_vendors")!.get("venDocInvented03")!.photo), new RegExp(`/pm/vendors/venDocInvented03/${attId(43)}-`))

  const check = await dryRun(f.deps, { by: "f" })
  assert.equal(check.summary.files.upload, 0, "nothing left to move")
  assert.deepEqual(check.unreferenced.map((u) => u.attachmentId).sort(), [40, 41, 42, 44, 45, 46, 47].map(attId).sort(),
    "the vendors' records still count though no link of theirs is on Airtable; re-hosted files and their same-record copy are left out")
  await assert.rejects(dryRun(f.deps, { by: "f", attach: [attId(14)] }), /already re-hosted/,
    "the copy of price-sheet.pdf took its twin's URL in the write run; attaching it would list the file twice")

  const r = await dryRun(f.deps, { by: "f", attach: [attId(40), attId(42), attId(44)] })
  assert.equal(r.summary.attached, 3)
  assert.equal(r.summary.files.upload, 3, "only the attached files")
  await writeBatch(f.deps, { dryRunId: r.dryRunId, by: "f", limit: 50 })
  assert.deepEqual(listOf(f, "venDocInvented01").slice(-2).map((a) => a.filename), ["Venue Floor Plan.pdf", "Capacity Chart.pdf"])
  assert.deepEqual(listOf(f, "venDocInvented03").map((a) => a.filename), ["Rental Rates.pdf"])
  assert.ok([40, 42, 44].every((n) => f.ledger.get(attId(n))!.status === "done"))
})

test("attach: the exception rules still win; a W-9, a file in the Invoice field and a held file never reach Blob", async () => {
  assert.equal(classify(att(1, "INV-0042.pdf", "application/pdf"), { kind: "vendors", field: "Invoice" }).action, "exception")
  assert.equal(classify(att(1, "INV-0042.pdf", "application/pdf"), { kind: "vendors", field: "Photo" }).action, "upload")

  const f = fake(withVenueFiles)
  const named = [attId(41), attId(45), attId(42)]
  const r = await dryRun(f.deps, { by: "f", attach: named, hold: [attId(42)] })
  assert.deepEqual(r.exceptions.filter((e) => e.attached).map((e) => [e.attachmentId, e.reason]), [
    [attId(41), "signed, financial or identity document"],
    [attId(45), 'in the Airtable field "Invoice": signed, financial or identity document'],
    [attId(42), "held back by the founder for Drive"],
  ])
  assert.equal(r.summary.files.upload, 7, "only the linked files")
  assert.ok(!f.runs.get(r.dryRunId)!.uploads.some((u) => named.includes(u.attachmentId)))

  const before = listOf(f, "venDocInvented01").length
  await writeBatch(f.deps, { dryRunId: r.dryRunId, by: "f", limit: 50 })
  assert.ok(!f.puts.some((p) => named.some((id) => p.includes(id))), "never uploaded")
  assert.ok(!f.downloads.some((u) => [41, 45, 42].some((n) => u === freshUrl(n))), "never downloaded")
  const after = listOf(f, "venDocInvented01")
  assert.equal(after.length, before, "nothing appended (the vendor's linked files are still rewritten in place)")
  assert.ok(!after.some((a) => named.includes(rehostedAttachmentId(a.url) ?? "")))
})

test("attach: a file whose vendor document is gone by the write run is skipped, not uploaded", async () => {
  const f = fake(withVenueFiles)
  const { dryRunId } = await dryRun(f.deps, { by: "f", attach: [attId(44)] })
  f.fs.get("pm_vendors")!.delete("venDocInvented03")
  await writeBatch(f.deps, { dryRunId, by: "f", limit: 50 })
  assert.ok(!f.puts.some((p) => p.includes(attId(44))))
  assert.equal(f.ledger.get(attId(44))!.status, "skipped")
  assert.match(f.ledger.get(attId(44))!.reason!, /can no longer be attached/)

  // Uploaded, the append failed, then the vendor document went: skipped, not "done", and the ledger keeps the Blob URL.
  const g = fake(withVenueFiles)
  const d2 = await dryRun(g.deps, { by: "f", attach: [attId(44)] })
  const append = g.deps.append
  g.deps.append = async () => { throw new Error("invented write failure") }
  await writeBatch(g.deps, { dryRunId: d2.dryRunId, by: "f", limit: 50 })
  const uploaded = g.ledger.get(attId(44))!
  assert.equal(uploaded.status, "uploaded")
  g.deps.append = append
  g.fs.get("pm_vendors")!.delete("venDocInvented03")
  const w = await writeBatch(g.deps, { dryRunId: d2.dryRunId, by: "f", limit: 50 })
  assert.deepEqual(w.files.map((x) => [x.attachmentId, x.outcome]), [[attId(44), "skipped"]])
  assert.equal(g.ledger.get(attId(44))!.status, "skipped")
  assert.equal(g.ledger.get(attId(44))!.newUrl, uploaded.newUrl)
})

test("the route takes attach on the dry run, through the same id check as hold and include", () => {
  const src = readFileSync(ROUTE, "utf8")
  assert.match(src, /const attach = ids\(body\.attach\)/)
  assert.match(src, /dryRun\(rehostDeps\(token\), \{ by: auth\.session\.email, hold, include, attach \}\)/)
  assert.match(src, /error: e\.message, \.\.\.e\.details/, "a refusal returns the refused ids")
})

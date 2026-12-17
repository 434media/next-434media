/**
 * TSK-78: re-host the project-management files that still live only in Airtable, before the workspace drops to Free on
 * 2027-01-09. The records are already in Firestore (`pm_events`, `pm_vendors`, `pm_speakers`, each with `airtable_id`);
 * only the file links still point at Airtable, and Airtable's attachment URLs expire a few hours after they are issued, so
 * a stored one never works. This module decides, offline, what happens to each link: it finds the Airtable attachment a
 * Firestore link came from, sorts it into upload, exception (Drive, never public) or drop, and groups the links that share
 * a file. It reads nothing and writes nothing; lib/airtable-rehost/run.ts does the I/O.
 *
 * Where the links came from: the Airtable reader that first filled these collections (lib/airtable-project-management.ts,
 * removed in 1a33d741) mapped Events "Photo/Banner" and "IMG AI", Vendors "Photo" and "Attachments", Speakers "Photo" or
 * else "Headshot" (into both `headshot` and `photo`), and SOPs "Attachments", each single field from its first attachment.
 * Event `links` were never filled from an attachment field, so a link there is matched by file name across the record.
 *
 * Attached files (the dry run's `attach`): Airtable files on a vendor's record that no Firestore link points at, which the
 * founder named to keep (venue information, 2026-12-17). They become uploads whose link step appends
 * `{ url, filename, type }` to the vendor's `attachments`, which the admin shows under Attachments.
 */

/** The founder's read-only token for the PM base (scopes data.records:read and schema.bases:read). Read by name only. */
export const PM_READ_TOKEN_ENV = "AIRTABLE_PM_READ_TOKEN"
/** The 434 Media Project Management base, named in types/project-management-types.ts. */
export const PM_BASE_ID = "appYlReVbar7qmCRe"

/** The run's own records: one ledger entry per Airtable attachment (old URL to new URL), the dry runs, and the stop switch. */
export const REHOST_COLLECTIONS = {
  LEDGER: "pm_file_rehost",
  RUNS: "pm_file_rehost_runs",
  SWITCH: { collection: "pm_file_rehost_meta", id: "switch" },
} as const

/** The same cap and the same types as the admin's own upload route (app/api/upload). */
export const MAX_BYTES = 50 * 1024 * 1024
export const ACCEPTED_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml",
  "video/mp4", "video/quicktime", "video/webm",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain", "text/csv", "text/markdown",
])

/** A dry run is good for this long; after it, the write run asks for a fresh one. */
export const DRY_RUN_TTL_MS = 7 * 24 * 60 * 60 * 1000

// ── Collections and the fields that hold links ───────────────────────────────────────────────────────────────────────

export type Kind = "events" | "vendors" | "speakers" | "sops"

export type SlotSpec =
  /** One link; filled from the first attachment of the first source field that has one. */
  | { field: string; shape: "single"; sources: string[] }
  /** A list of `{ url, <hint> }`; matched by file name within the source fields, or every attachment field when "any". */
  | { field: string; shape: "array"; hintKey: "filename" | "label"; sources: string[] | "any" }

export interface CollectionSpec {
  kind: Kind
  collection: string
  /** The Airtable table, by the name the old reader used. */
  table: string
  /** Fields that name the record, for the drop rules and the report. */
  nameFields: string[]
  slots: SlotSpec[]
  /** False: reported in the dry run, never written. */
  write: boolean
}

export const SPECS: readonly CollectionSpec[] = [
  {
    kind: "events", collection: "pm_events", table: "Events", nameFields: ["name"], write: true,
    slots: [
      { field: "photo_banner", shape: "single", sources: ["Photo/Banner"] },
      { field: "img_ai", shape: "single", sources: ["IMG AI"] },
      { field: "links", shape: "array", hintKey: "label", sources: "any" },
    ],
  },
  {
    kind: "vendors", collection: "pm_vendors", table: "Vendors", nameFields: ["name", "company"], write: true,
    slots: [
      { field: "photo", shape: "single", sources: ["Photo"] },
      { field: "attachments", shape: "array", hintKey: "filename", sources: ["Attachments"] },
    ],
  },
  {
    kind: "speakers", collection: "pm_speakers", table: "Speakers", nameFields: ["name"], write: true,
    slots: [
      { field: "headshot", shape: "single", sources: ["Photo", "Headshot"] },
      { field: "photo", shape: "single", sources: ["Photo", "Headshot"] },
    ],
  },
  // Not in the approved scope (vendors, events, speakers). Listed so the dry run answers whether SOPs hold Airtable links.
  {
    kind: "sops", collection: "pm_sops", table: "SOPs", nameFields: ["title"], write: false,
    slots: [{ field: "attachments", shape: "array", hintKey: "filename", sources: ["Attachments"] }],
  },
]

// ── Airtable links ───────────────────────────────────────────────────────────────────────────────────────────────────

const AIRTABLE_HOST = /(^|\.)airtable\.com$|(^|\.)airtableusercontent\.com$/i
/** Where Airtable serves attachment bytes: the only hosts the run downloads from. */
const CONTENT_HOST = /^dl\.airtable\.com$|(^|\.)airtableusercontent\.com$/i

function host(url: string): string | null {
  try {
    const u = new URL(url)
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.toLowerCase() : null
  } catch {
    return null
  }
}

/** A link stored in Firestore that points at Airtable (and so is dead, or will be). */
export function isAirtableUrl(url: unknown): url is string {
  if (typeof url !== "string") return false
  const h = host(url.trim())
  return !!h && AIRTABLE_HOST.test(h)
}

/** A fresh attachment URL from the Airtable API that the run may download: https on Airtable's content hosts only. */
export function isAirtableContentUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === "https:" && CONTENT_HOST.test(u.hostname)
  } catch {
    return false
  }
}

/** A re-hosted file's Blob path: `pm/<kind>/<Firestore id>/<attachment id>-<name>` (see blobPath below). */
const REHOSTED_PATH = /^\/pm\/[a-z]+\/[^/]+\/(att[A-Za-z0-9]{14})-[^/]*$/

/** The Airtable attachment a link was re-hosted from, read off its Blob path; undefined for any other link. */
export function rehostedAttachmentId(url: unknown): string | undefined {
  const u = text(url)?.trim()
  if (!u) return undefined
  try {
    return new URL(u).pathname.match(REHOSTED_PATH)?.[1]
  } catch {
    return undefined
  }
}

/** A list entry that already holds this file: the same URL, or a Blob URL re-hosted from the same Airtable attachment. */
export function holdsAttachment(item: unknown, url: string, attachmentId: string): boolean {
  if (!item || typeof item !== "object") return false
  const u = text((item as Record<string, unknown>).url)?.trim()
  return !!u && (u === url || rehostedAttachmentId(u) === attachmentId)
}

/**
 * A document's list with an attached file added as `{ url, filename, type }` (the VendorAttachment shape the admin renders),
 * or why not: "present" when an entry already holds the file, "changed" when the field holds something other than a list.
 */
export function appendAttachment(
  current: unknown,
  newUrl: string,
  add: { attachmentId: string; filename: string; type: string },
): unknown[] | "present" | "changed" {
  if (current != null && !Array.isArray(current)) return "changed"
  const list: unknown[] = current ?? []
  if (list.some((item) => holdsAttachment(item, newUrl, add.attachmentId))) return "present"
  return [...list, { url: newUrl, filename: add.filename, type: add.type }]
}

/** Firestore values synced from Airtable formula fields can be `{ value }` wrappers (lib/firestore-project-management.ts). */
export function text(v: unknown): string | undefined {
  if (typeof v === "string") return v
  if (v && typeof v === "object" && "value" in v && typeof (v as { value: unknown }).value === "string") {
    return (v as { value: string }).value
  }
  return undefined
}

// ── Slots: the Firestore links that still point at Airtable ─────────────────────────────────────────────────────────

export interface Slot {
  kind: Kind
  collection: string
  docId: string
  /** The Airtable record this document came from. */
  airtableId?: string
  recordName?: string
  field: string
  /** Position in an array field; absent for a single field. */
  index?: number
  /** The file name or label stored beside an array link. */
  hint?: string
  url: string
}

const RECORD_ID = /^rec[A-Za-z0-9]{14}$/

export function airtableIdOf(docId: string, data: Record<string, unknown>): string | undefined {
  const stored = text(data.airtable_id)?.trim()
  if (stored && RECORD_ID.test(stored)) return stored
  // The old sync wrote each record under its Airtable id.
  return RECORD_ID.test(docId) ? docId : undefined
}

export function recordNameOf(spec: CollectionSpec, data: Record<string, unknown>): string | undefined {
  for (const f of spec.nameFields) {
    const v = text(data[f])?.trim()
    if (v) return v
  }
  return undefined
}

/** Every link in one document that points at Airtable. */
export function slotsOf(spec: CollectionSpec, docId: string, data: Record<string, unknown>): Slot[] {
  const base = {
    kind: spec.kind, collection: spec.collection, docId,
    airtableId: airtableIdOf(docId, data), recordName: recordNameOf(spec, data),
  }
  const out: Slot[] = []
  for (const s of spec.slots) {
    const value = data[s.field]
    if (s.shape === "single") {
      const url = text(value)?.trim()
      if (isAirtableUrl(url)) out.push({ ...base, field: s.field, url })
      continue
    }
    if (!Array.isArray(value)) continue
    value.forEach((item, index) => {
      if (!item || typeof item !== "object") return
      const url = text((item as Record<string, unknown>).url)?.trim()
      if (!isAirtableUrl(url)) return
      const hint = text((item as Record<string, unknown>)[s.hintKey])?.trim() || undefined
      out.push({ ...base, field: s.field, index, hint, url })
    })
  }
  return out
}

/** The Airtable attachments a document's links were already re-hosted from, read off their Blob paths. */
export function rehostedIdsOf(spec: CollectionSpec, data: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const s of spec.slots) {
    const value = data[s.field]
    const urls = s.shape === "single"
      ? [value]
      : Array.isArray(value) ? value.map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>).url : undefined)) : []
    for (const url of urls) {
      const id = rehostedAttachmentId(url)
      if (id) out.push(id)
    }
  }
  return out
}

// ── Airtable records and matching ────────────────────────────────────────────────────────────────────────────────────

export interface AirtableAttachment {
  id: string
  url: string
  filename: string
  size: number
  type: string
}

/** One Airtable record, holding only its attachment fields. */
export interface AirtableRecord {
  id: string
  tableId: string
  table: string
  fields: Record<string, AirtableAttachment[]>
}

export type Match =
  | { ok: true; field: string; attachment: AirtableAttachment }
  | { ok: false; reason: string }

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * The attachment a slot was filled from. `nth` is how many earlier slots in the same array carried the same hint, so two
 * links to two files with the same name each find their own.
 */
export function matchSlot(spec: SlotSpec, slot: Slot, record: AirtableRecord | undefined, nth = 0): Match {
  if (!slot.airtableId) return { ok: false, reason: "the document has no Airtable record id" }
  if (!record) return { ok: false, reason: `Airtable has no record ${slot.airtableId} in this table` }
  if (spec.shape === "single") {
    for (const source of spec.sources) {
      const first = record.fields[source]?.[0]
      if (first) return { ok: true, field: source, attachment: first }
    }
    return { ok: false, reason: `no file in Airtable ${spec.sources.map((s) => `"${s}"`).join(" or ")}` }
  }
  const sources = spec.sources === "any" ? Object.keys(record.fields) : spec.sources
  const pool = sources.flatMap((field) => (record.fields[field] ?? []).map((attachment) => ({ field, attachment })))
  if (slot.hint) {
    const named = pool.filter((p) => sameName(p.attachment.filename, slot.hint!))
    if (named.length > nth) return { ok: true, ...named[nth] }
    return { ok: false, reason: `no Airtable file named "${slot.hint}"` }
  }
  // No name beside the link: the old reader copied a single field's attachments in order, so the position still holds.
  if (spec.sources !== "any" && spec.sources.length === 1 && slot.index !== undefined) {
    const byPosition = record.fields[spec.sources[0]]?.[slot.index]
    if (byPosition) return { ok: true, field: spec.sources[0], attachment: byPosition }
  }
  return { ok: false, reason: "no file name beside the link to match on" }
}

// ── Classification ───────────────────────────────────────────────────────────────────────────────────────────────────

export type Action = "upload" | "exception" | "drop"

/** A word, delimited by anything that is not a letter or digit, so "designed" never reads as "signed". */
const word = (alternatives: string) => new RegExp(`(^|[^a-z0-9])(${alternatives})([^a-z0-9]|$)`, "i")

/**
 * Signed, financial and identity documents never get a public URL (Security Policy 7.1): they go on the exception list for
 * the Drive folder `PM Files/<kind>/<id>`. A photo of a W-9 is still a W-9, so this applies to images too.
 */
const SENSITIVE = word(
  "contracts?|agreements?|w-?9s?|coi|certificates?[^a-z0-9]*of[^a-z0-9]*insurance|insurance|invoices?|receipts?|" +
    "nda|msa|sow|statement[^a-z0-9]*of[^a-z0-9]*work|signed|executed|tax|taxes|ein|ach|bank|banking|routing|" +
    "void(ed)?[^a-z0-9]*checks?|passports?|licen[cs]es?|ssn",
)
/** The founder's earlier drops: test, draft and sample files and records. */
const DROP_WORD = word("test|tests|draft|drafts|sample|samples")
const AIM = word("aim")
const PRESENTATION_EXT = /\.(pptx?|key|odp)$/i
const PRESENTATION_WORD = word("presentation|presentations|deck|decks|slides?")

const stem = (filename: string) => filename.replace(/\.[^.]*$/, "")

export interface Classification {
  action: Action
  reason: string
}

export interface ClassifyContext {
  kind: Kind
  recordName?: string
  /** Attachment ids the founder asked to hold back for Drive. */
  hold?: ReadonlySet<string>
  /** Attachment ids the founder asked to keep despite a drop rule. Never overrides an exception. */
  include?: ReadonlySet<string>
  /** The Airtable field the file sits in: a file in a field such as "Invoice" is that document, whatever its name. */
  field?: string
}

/** Exceptions first (they must reach the Drive list whatever else is true of them), then drops, else upload. */
export function classify(att: AirtableAttachment, ctx: ClassifyContext): Classification {
  const name = att.filename ?? ""
  if (ctx.hold?.has(att.id)) return { action: "exception", reason: "held back by the founder for Drive" }
  if (SENSITIVE.test(stem(name))) return { action: "exception", reason: "signed, financial or identity document" }
  if (ctx.field && SENSITIVE.test(ctx.field)) {
    return { action: "exception", reason: `in the Airtable field "${ctx.field}": signed, financial or identity document` }
  }
  if (!ACCEPTED_TYPES.has((att.type ?? "").toLowerCase())) {
    return { action: "exception", reason: `type ${att.type || "unknown"} is not one the admin's upload accepts` }
  }
  if (att.size > MAX_BYTES) return { action: "exception", reason: "over the admin's 50 MB upload cap" }
  if (!ctx.include?.has(att.id)) {
    if (!(att.size > 0)) return { action: "drop", reason: "empty file" }
    if (DROP_WORD.test(stem(name))) return { action: "drop", reason: "test, draft or sample file" }
    if (ctx.recordName && DROP_WORD.test(ctx.recordName)) return { action: "drop", reason: "test, draft or sample record" }
    const presentation = PRESENTATION_EXT.test(name) || /presentation/i.test(att.type ?? "") || PRESENTATION_WORD.test(stem(name))
    if (presentation && (AIM.test(stem(name)) || (!!ctx.recordName && AIM.test(ctx.recordName)))) {
      return { action: "drop", reason: "AIM presentation" }
    }
  }
  return { action: "upload", reason: att.type.startsWith("image/") ? "image" : "public-safe document" }
}

// ── The plan ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface SlotRef {
  collection: string
  docId: string
  field: string
  index?: number
  /** The Airtable URL the link holds; empty for an append, where no link held the file. */
  oldUrl: string
  /** An attached file: the link step appends `{ url, filename, type }` to the list in `field` instead of changing a link. */
  append?: { attachmentId: string; filename: string; type: string }
}

/** Where an attached file goes: the vendor's own list of files (VendorAttachment, shown under Attachments). */
export const ATTACH_TARGET = { kind: "vendors", field: "attachments" } as const satisfies { kind: Kind; field: string }

/** The Airtable URLs a file's links held before; an append replaced none. */
export const oldUrlsOf = (slots: readonly SlotRef[]): string[] => slots.filter((s) => !s.append).map((s) => s.oldUrl)

/** One Airtable attachment and every Firestore link filled from it. */
export interface PlanUnit {
  attachmentId: string
  recordId: string
  tableId: string
  kind: Kind
  collection: string
  /** Where its Blob path lives: the first document that links to it. */
  docId: string
  airtableField: string
  filename: string
  type: string
  size: number
  recordName?: string
  action: Action
  reason: string
  /** Another attachment in the same record with the same name and size: these links take that file's new URL. */
  duplicateOf?: string
  slots: SlotRef[]
}

export interface UnmatchedSlot extends SlotRef {
  kind: Kind
  airtableId?: string
  reason: string
}

export interface Plan {
  units: PlanUnit[]
  unmatched: UnmatchedSlot[]
  /**
   * Airtable files on records the admin holds (a Firestore document carries the record's id) that no Firestore link points
   * at, neither an Airtable link nor one re-hosted from it: reported, not moved, unless the dry run attaches them.
   */
  unreferenced: { recordId: string; kind: Kind; field: string; attachmentId: string; filename: string; size: number }[]
  /** The same name and size on different records: reported, not merged. */
  possibleDuplicates: { filename: string; size: number; attachmentIds: string[] }[]
  /** Ids named in `attach` that cannot be attached, and why. The dry run refuses them. */
  attachRefused: { attachmentId: string; reason: string }[]
}

export interface PlanInput {
  docs: Partial<Record<Kind, { id: string; data: Record<string, unknown> }[]>>
  /** Every fetched record, by Airtable record id. */
  records: ReadonlyMap<string, AirtableRecord>
  hold?: ReadonlySet<string>
  include?: ReadonlySet<string>
  /** Unreferenced vendor files to keep: each becomes an upload appended to its vendor's `attachments`. */
  attach?: ReadonlySet<string>
  specs?: readonly CollectionSpec[]
}

export function buildPlan(input: PlanInput): Plan {
  const specs = input.specs ?? SPECS
  const units = new Map<string, PlanUnit>()
  const unmatched: UnmatchedSlot[] = []
  /** Every record a Firestore document of its own table carries, with those documents. */
  const holders = new Map<string, { spec: CollectionSpec; docs: { id: string; recordName?: string }[] }>()
  /** Attachments a link was already re-hosted from: referenced, though no Airtable link points at them any more. */
  const rehosted = new Set<string>()

  for (const spec of specs) {
    for (const doc of input.docs[spec.kind] ?? []) {
      const heldId = airtableIdOf(doc.id, doc.data)
      const held = heldId ? input.records.get(heldId) : undefined
      if (held && held.table === spec.table) {
        if (!holders.has(held.id)) holders.set(held.id, { spec, docs: [] })
        holders.get(held.id)!.docs.push({ id: doc.id, recordName: recordNameOf(spec, doc.data) })
      }
      for (const id of rehostedIdsOf(spec, doc.data)) rehosted.add(id)
      const slots = slotsOf(spec, doc.id, doc.data)
      const seen = new Map<string, number>()
      for (const slot of slots) {
        const slotSpec = spec.slots.find((s) => s.field === slot.field)!
        const hintKey = `${slot.field}\u0000${(slot.hint ?? "").toLowerCase()}`
        const nth = slot.hint ? seen.get(hintKey) ?? 0 : 0
        if (slot.hint) seen.set(hintKey, nth + 1)
        const record = slot.airtableId ? input.records.get(slot.airtableId) : undefined
        const ref: SlotRef = { collection: spec.collection, docId: doc.id, field: slot.field, index: slot.index, oldUrl: slot.url }
        const m = matchSlot(slotSpec, slot, record, nth)
        if (!m.ok) {
          unmatched.push({ ...ref, kind: spec.kind, airtableId: slot.airtableId, reason: m.reason })
          continue
        }
        const existing = units.get(m.attachment.id)
        if (existing) {
          existing.slots.push(ref)
          continue
        }
        const c = classify(m.attachment, {
          kind: spec.kind, recordName: slot.recordName, hold: input.hold, include: input.include, field: m.field,
        })
        units.set(m.attachment.id, {
          attachmentId: m.attachment.id,
          recordId: record!.id,
          tableId: record!.tableId,
          kind: spec.kind,
          collection: spec.collection,
          docId: doc.id,
          airtableField: m.field,
          filename: m.attachment.filename,
          type: m.attachment.type,
          size: m.attachment.size,
          recordName: slot.recordName,
          action: spec.write ? c.action : "drop",
          reason: spec.write ? c.reason : "out of scope: reported only",
          slots: [ref],
        })
      }
    }
  }

  const unreferenced: Plan["unreferenced"] = []
  const copyKey = (a: AirtableAttachment) => `${a.filename.toLowerCase()}\u0000${a.size}`
  for (const [recordId, { spec }] of holders) {
    const fields = Object.entries(input.records.get(recordId)!.fields)
    // A same-record copy (same name and size) of a re-hosted file: the write run gave its links that file's URL, so it is kept.
    const kept = new Set(fields.flatMap(([, atts]) => atts.filter((a) => rehosted.has(a.id)).map(copyKey)))
    for (const [field, atts] of fields) {
      for (const a of atts) {
        if (units.has(a.id) || rehosted.has(a.id)) continue
        if (kept.has(copyKey(a))) {
          rehosted.add(a.id)
          continue
        }
        unreferenced.push({ recordId, kind: spec.kind, field, attachmentId: a.id, filename: a.filename, size: a.size })
      }
    }
  }

  // Attached files: each named id must be an unreferenced file on the record of exactly one vendor document.
  const attachRefused: Plan["attachRefused"] = []
  for (const id of input.attach ?? []) {
    const refuse = (reason: string) => attachRefused.push({ attachmentId: id, reason })
    const at = unreferenced.findIndex((u) => u.attachmentId === id)
    if (at < 0) {
      refuse(units.has(id)
        ? "a Firestore link already points at it, so the run moves it as that link"
        : rehosted.has(id)
          ? "already re-hosted: a Firestore link holds its Blob copy"
          : "not a file on any Airtable record the admin holds")
      continue
    }
    const u = unreferenced[at]
    const holder = holders.get(u.recordId)!
    if (u.kind !== ATTACH_TARGET.kind) {
      refuse(`on a ${u.kind} record; attach takes vendors' files only`)
      continue
    }
    if (holder.docs.length !== 1) {
      refuse(`${holder.docs.length} vendor documents hold Airtable record ${u.recordId}`)
      continue
    }
    const record = input.records.get(u.recordId)!
    const a = record.fields[u.field].find((x) => x.id === id)!
    const doc = holder.docs[0]
    const c = classify(a, { kind: u.kind, recordName: doc.recordName, hold: input.hold, include: input.include, field: u.field })
    unreferenced.splice(at, 1)
    units.set(id, {
      attachmentId: id,
      recordId: record.id,
      tableId: record.tableId,
      kind: u.kind,
      collection: holder.spec.collection,
      docId: doc.id,
      airtableField: u.field,
      filename: a.filename,
      type: a.type,
      size: a.size,
      recordName: doc.recordName,
      action: holder.spec.write ? c.action : "drop",
      reason: holder.spec.write ? c.reason : "out of scope: reported only",
      slots: [{
        collection: holder.spec.collection, docId: doc.id, field: ATTACH_TARGET.field, oldUrl: "",
        append: { attachmentId: id, filename: a.filename, type: a.type },
      }],
    })
  }

  // Same record, same name and size: one upload, and the other links take its URL.
  const firstInRecord = new Map<string, PlanUnit>()
  for (const u of units.values()) {
    if (u.action !== "upload") continue
    const key = `${u.recordId}\u0000${u.filename.toLowerCase()}\u0000${u.size}`
    const first = firstInRecord.get(key)
    if (first) {
      u.duplicateOf = first.attachmentId
      u.reason = `duplicate of ${first.filename} in the same record`
    } else firstInRecord.set(key, u)
  }

  const byContent = new Map<string, Set<string>>()
  const recordOf = new Map<string, string>()
  for (const u of units.values()) {
    if (u.duplicateOf) continue
    const key = `${u.filename.toLowerCase()}\u0000${u.size}`
    if (!byContent.has(key)) byContent.set(key, new Set())
    byContent.get(key)!.add(u.attachmentId)
    recordOf.set(u.attachmentId, u.recordId)
  }
  const possibleDuplicates = [...byContent.entries()]
    .filter(([, ids]) => new Set([...ids].map((id) => recordOf.get(id))).size > 1)
    .map(([key, ids]) => {
      const [filename, size] = key.split("\u0000")
      return { filename, size: Number(size), attachmentIds: [...ids].sort() }
    })

  return { units: [...units.values()], unmatched, unreferenced, possibleDuplicates, attachRefused }
}

// ── The summary the dry run returns ─────────────────────────────────────────────────────────────────────────────────

export interface Summary {
  /** Firestore links still on Airtable, by collection and field. */
  links: Record<string, Record<string, number>>
  files: Record<Action, number>
  bytes: Record<Action, number>
  /** Links that share a file with another link (headshot and photo, or a same-record duplicate). */
  sharedLinks: number
  sameRecordDuplicates: number
  possibleDuplicates: number
  unmatched: number
  unreferenced: number
  /** Files the dry run attached (its `attach`), whatever their action; `files` and `bytes` count them too. */
  attached: number
}

export function summarize(plan: Plan): Summary {
  const links: Summary["links"] = {}
  const files: Summary["files"] = { upload: 0, exception: 0, drop: 0 }
  const bytes: Summary["bytes"] = { upload: 0, exception: 0, drop: 0 }
  let sharedLinks = 0
  let sameRecordDuplicates = 0
  const count = (collection: string, field: string) => {
    links[collection] ??= {}
    links[collection][field] = (links[collection][field] ?? 0) + 1
  }
  for (const u of plan.units) {
    for (const s of u.slots) if (!s.append) count(s.collection, s.field)
    sharedLinks += u.slots.length - 1
    if (u.duplicateOf) {
      sameRecordDuplicates += 1
      sharedLinks += u.slots.length
      continue
    }
    files[u.action] += 1
    bytes[u.action] += u.size
  }
  for (const s of plan.unmatched) count(s.collection, s.field)
  return {
    links, files, bytes, sharedLinks, sameRecordDuplicates,
    possibleDuplicates: plan.possibleDuplicates.length,
    unmatched: plan.unmatched.length,
    unreferenced: plan.unreferenced.length,
    attached: plan.units.filter((u) => u.slots.some((s) => s.append)).length,
  }
}

/** The Blob path: `pm/<kind>/<Firestore id>/<attachment id>-<original name>`; Blob adds a random suffix. */
export function blobPathPrefix(u: Pick<PlanUnit, "kind" | "docId" | "attachmentId">): string {
  return `pm/${u.kind}/${u.docId}/${u.attachmentId}-`
}

export function blobPath(u: Pick<PlanUnit, "kind" | "docId" | "attachmentId" | "filename">): string {
  const safe = (u.filename || "file").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(-100) || "file"
  return `${blobPathPrefix(u)}${safe}`
}

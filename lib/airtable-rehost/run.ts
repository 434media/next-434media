import { attachmentsOf, type AirtableReader, type AirtableTable } from "./airtable"
import {
  ATTACH_TARGET, blobPath, blobPathPrefix, buildPlan, DRY_RUN_TTL_MS, holdsAttachment, oldUrlsOf, SPECS, summarize,
  type AirtableAttachment, type AirtableRecord, type CollectionSpec, type Kind, type Plan, type PlanUnit, type SlotRef,
  type Summary, type UnmatchedSlot,
} from "./plan"

/**
 * TSK-78's two runs, with every outside call injected (lib/airtable-rehost/server.ts wires the real ones).
 *
 * The dry run reads only: the base's schema, the attachment fields of every record in the mapped tables, and the
 * Firestore documents. It returns the counts, bytes, shared files, drops, unmatched links and the exception list for
 * Drive, and keeps one record of what it saw (its only write), which the write run must name.
 *
 * The write run takes the dry run's upload list and works through it in batches. For each file it fetches a fresh
 * Airtable URL, downloads the bytes on the server, uploads them to the admin's Blob store, reads the upload back and
 * compares it byte for byte, and only then changes the Firestore link, in a transaction that changes it only if it still
 * holds the old Airtable URL. An attached file (the dry run's `attach`) has no link to change: its link step appends
 * `{ url, filename, type }` to the vendor's `attachments`, in a transaction, unless an entry already has that URL or was
 * re-hosted from the same attachment. Every file gets a ledger entry (old URL to new URL). Re-running is safe: a finished
 * file is skipped, an upload a crash left behind is found by its path and reused, a link someone has since changed is
 * left alone, and an attached file is never appended twice. Nothing is ever deleted from Airtable, and nothing here
 * deletes from Blob.
 */

export interface StoredDryRun {
  id: string
  createdAt: number
  by: string
  summary: Summary
  /** The files the write run may upload, in order. Duplicates ride with the file they duplicate. */
  uploads: { attachmentId: string; recordId: string; tableId: string; kind: Kind; docIds: string[] }[]
  hold: string[]
  include: string[]
  /** Absent on dry runs stored before `attach` existed. */
  attach?: string[]
}

export type LedgerStatus = "uploaded" | "done" | "failed" | "skipped"

export interface LedgerEntry {
  status: LedgerStatus
  attachmentId: string
  recordId: string
  kind: Kind
  filename: string
  contentType: string
  size: number
  sha256?: string
  /** The Airtable URL each link held before; dead by design, kept as the record of what was replaced. */
  oldUrls: string[]
  newUrl?: string
  pathname?: string
  slots?: (SlotRef & { result: RewriteResult; duplicateOf?: string })[]
  reason?: string
  dryRunId: string
  at: number
  by: string
}

/** A link: rewritten, or left alone because it changed or its document is gone. An append: appended, or already present. */
export type RewriteResult = "rewritten" | "changed" | "missing" | "appended" | "present"

export interface RehostDeps {
  airtable: AirtableReader
  readDocs(collection: string): Promise<{ id: string; data: Record<string, unknown> }[]>
  readDoc(collection: string, id: string): Promise<Record<string, unknown> | null>
  /** Sets one link to `newUrl` only if it still holds `oldUrl`. */
  rewrite(slot: SlotRef, newUrl: string): Promise<RewriteResult>
  /**
   * For a slot with `append`: adds `{ url: newUrl, filename, type }` to the document's list, in a transaction, unless an
   * entry already holds that URL or was re-hosted from the same attachment ("present"). "changed" if the field is not a list.
   */
  append(slot: SlotRef, newUrl: string): Promise<RewriteResult>
  ledger: {
    get(attachmentId: string): Promise<LedgerEntry | null>
    set(attachmentId: string, entry: LedgerEntry): Promise<void>
    statuses(): Promise<Map<string, LedgerStatus>>
  }
  runs: {
    save(run: Omit<StoredDryRun, "id">): Promise<string>
    get(id: string): Promise<StoredDryRun | null>
  }
  /** Stopped when the run's own switch or the agents' Stop all says so; a read that fails counts as stopped. */
  stopped(): Promise<boolean>
  download(url: string): Promise<Uint8Array>
  blob: {
    find(prefix: string): Promise<{ url: string; pathname: string; size: number }[]>
    put(pathname: string, bytes: Uint8Array, contentType: string): Promise<{ url: string; pathname: string }>
    read(url: string): Promise<Uint8Array>
  }
  sha256(bytes: Uint8Array): string
  now(): number
}

// ── Reading Airtable ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface SchemaCheck {
  kind: Kind
  table: string
  tableId?: string
  /** Mapped source fields that are missing or are not attachment fields. */
  missing: string[]
  /** Attachment fields the map does not name (event links may still match one by file name): listed so none is overlooked. */
  unmapped: string[]
}

function attachmentFields(t: AirtableTable): string[] {
  return t.fields.filter((f) => f.type === "multipleAttachments").map((f) => f.name)
}

export function checkSchema(tables: AirtableTable[], specs: readonly CollectionSpec[] = SPECS): SchemaCheck[] {
  return specs.map((spec) => {
    const t = tables.find((x) => x.name === spec.table)
    if (!t) return { kind: spec.kind, table: spec.table, missing: [`table "${spec.table}"`], unmapped: [] }
    const att = attachmentFields(t)
    const named = new Set(spec.slots.flatMap((s) => (s.sources === "any" ? [] : s.sources)))
    return {
      kind: spec.kind, table: spec.table, tableId: t.id,
      missing: [...named].filter((n) => !att.includes(n)),
      unmapped: att.filter((n) => !named.has(n)),
    }
  })
}

function toRecord(raw: { id: string; fields: Record<string, unknown> }, table: AirtableTable, fields: string[]): AirtableRecord {
  const out: AirtableRecord = { id: raw.id, tableId: table.id, table: table.name, fields: {} }
  for (const f of fields) {
    const atts = attachmentsOf(raw.fields[f])
    if (atts.length) out.fields[f] = atts
  }
  return out
}

// ── The dry run ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface DryRunReport {
  dryRunId: string
  summary: Summary
  schema: SchemaCheck[]
  /** For Drive: never uploaded, link left as it is. */
  exceptions: ReportRow[]
  drops: ReportRow[]
  uploads: ReportRow[]
  unmatched: UnmatchedSlot[]
  unreferenced: Plan["unreferenced"]
  possibleDuplicates: Plan["possibleDuplicates"]
}

export interface ReportRow {
  attachmentId: string
  recordId: string
  kind: Kind
  collection: string
  docId: string
  recordName?: string
  airtableField: string
  filename: string
  type: string
  size: number
  reason: string
  links: number
  duplicateOf?: string
  /** An attached file: its link step appends it to the vendor's attachments. */
  attached?: true
}

const row = (u: PlanUnit): ReportRow => ({
  attachmentId: u.attachmentId, recordId: u.recordId, kind: u.kind, collection: u.collection, docId: u.docId,
  recordName: u.recordName, airtableField: u.airtableField, filename: u.filename, type: u.type, size: u.size,
  reason: u.reason, links: u.slots.length, duplicateOf: u.duplicateOf,
  ...(u.slots.some((s) => s.append) ? { attached: true as const } : {}),
})

export async function dryRun(
  deps: RehostDeps,
  opts: { by: string; hold?: string[]; include?: string[]; attach?: string[]; specs?: readonly CollectionSpec[] },
): Promise<DryRunReport> {
  const specs = opts.specs ?? SPECS
  const tables = await deps.airtable.tables()
  const schema = checkSchema(tables, specs)

  const records = new Map<string, AirtableRecord>()
  const docs: Partial<Record<Kind, { id: string; data: Record<string, unknown> }[]>> = {}
  for (const spec of specs) {
    const check = schema.find((s) => s.kind === spec.kind)!
    const table = tables.find((t) => t.id === check.tableId)
    if (table) {
      const fields = attachmentFields(table)
      if (fields.length) for (const raw of await deps.airtable.records(table.id, fields)) records.set(raw.id, toRecord(raw, table, fields))
    }
    docs[spec.kind] = await deps.readDocs(spec.collection)
  }

  const hold = new Set(opts.hold ?? [])
  const include = new Set(opts.include ?? [])
  const attach = new Set(opts.attach ?? [])
  const plan = buildPlan({ docs, records, hold, include, attach, specs })
  // Refused before the report is stored, so the write run can never be given a run that names a file it cannot attach.
  if (plan.attachRefused.length) {
    throw new RehostRefusal(
      `attach refused: ${plan.attachRefused.map((r) => `${r.attachmentId} (${r.reason})`).join("; ")}`,
      400,
      { refused: plan.attachRefused },
    )
  }
  const summary = summarize(plan)

  const uploadUnits = plan.units.filter((u) => u.action === "upload" && !u.duplicateOf)
  const uploads = uploadUnits.map((u) => ({
    attachmentId: u.attachmentId, recordId: u.recordId, tableId: u.tableId, kind: u.kind,
    docIds: [...new Set(plan.units
      .filter((x) => x.attachmentId === u.attachmentId || x.duplicateOf === u.attachmentId)
      .flatMap((x) => x.slots.map((s) => s.docId)))],
  }))
  const dryRunId = await deps.runs.save({
    createdAt: deps.now(), by: opts.by, summary, uploads, hold: [...hold], include: [...include], attach: [...attach],
  })

  return {
    dryRunId,
    summary,
    schema,
    exceptions: plan.units.filter((u) => u.action === "exception").map(row),
    drops: plan.units.filter((u) => u.action === "drop").map(row),
    uploads: plan.units.filter((u) => u.action === "upload").map(row),
    unmatched: plan.unmatched,
    unreferenced: plan.unreferenced,
    possibleDuplicates: plan.possibleDuplicates,
  }
}

// ── The write run ────────────────────────────────────────────────────────────────────────────────────────────────────

export class RehostRefusal extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409, readonly details?: Record<string, unknown>) {
    super(message)
    this.name = "RehostRefusal"
  }
}

export interface FileResult {
  attachmentId: string
  filename: string
  outcome: "rehosted" | "reused" | "skipped" | "failed"
  newUrl?: string
  reason?: string
  links?: { collection: string; docId: string; field: string; index?: number; result: RewriteResult }[]
}

export interface WriteReport {
  dryRunId: string
  stopped: boolean
  outOfTime: boolean
  files: FileResult[]
  /** Files in the dry run's upload list not yet done, after this batch. */
  remaining: number
  done: number
  failed: number
}

const equal = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((v, i) => v === b[i])

export async function writeBatch(
  deps: RehostDeps,
  opts: { dryRunId: string; by: string; limit?: number; deadline?: number; specs?: readonly CollectionSpec[] },
): Promise<WriteReport> {
  const specs = opts.specs ?? SPECS
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 50))
  const dry = await deps.runs.get(opts.dryRunId)
  if (!dry) throw new RehostRefusal("No dry run with that id. Run a dry run first.", 404)
  if (deps.now() - dry.createdAt > DRY_RUN_TTL_MS) throw new RehostRefusal("That dry run is more than 7 days old. Run a fresh one.", 409)

  const report: WriteReport = { dryRunId: dry.id, stopped: false, outOfTime: false, files: [], remaining: 0, done: 0, failed: 0 }
  if (await deps.stopped()) {
    report.stopped = true
    return finish(deps, dry, report)
  }

  const statuses = await deps.ledger.statuses()
  const pending = dry.uploads.filter((u) => !["done", "skipped"].includes(statuses.get(u.attachmentId) ?? "")).slice(0, limit)
  if (!pending.length) return finish(deps, dry, report)

  // Fresh URLs: one list call per table, limited to this batch's records.
  const tables = await deps.airtable.tables()
  const schema = checkSchema(tables, specs)
  const records = new Map<string, AirtableRecord>()
  const byTable = new Map<string, Set<string>>()
  for (const p of pending) {
    if (!byTable.has(p.tableId)) byTable.set(p.tableId, new Set())
    byTable.get(p.tableId)!.add(p.recordId)
  }
  for (const [tableId, ids] of byTable) {
    const table = tables.find((t) => t.id === tableId && schema.some((s) => s.tableId === tableId))
    if (!table) continue
    const fields = attachmentFields(table)
    const list = [...ids]
    for (let i = 0; i < list.length; i += 50) {
      for (const raw of await deps.airtable.records(table.id, fields, list.slice(i, i + 50))) records.set(raw.id, toRecord(raw, table, fields))
    }
  }

  const hold = new Set(dry.hold)
  const include = new Set(dry.include)
  const attach = new Set(dry.attach ?? [])
  for (const p of pending) {
    if (await deps.stopped()) {
      report.stopped = true
      break
    }
    if (opts.deadline && deps.now() > opts.deadline) {
      report.outOfTime = true
      break
    }
    report.files.push(await rehostOne(deps, dry, p, records, { hold, include, attach, specs, by: opts.by }))
  }
  return finish(deps, dry, report)
}

async function finish(deps: RehostDeps, dry: StoredDryRun, report: WriteReport): Promise<WriteReport> {
  const statuses = await deps.ledger.statuses()
  for (const u of dry.uploads) {
    const s = statuses.get(u.attachmentId)
    if (s === "done" || s === "skipped") report.done += 1
    else report.remaining += 1
    if (s === "failed") report.failed += 1
  }
  return report
}

async function rehostOne(
  deps: RehostDeps,
  dry: StoredDryRun,
  p: StoredDryRun["uploads"][number],
  records: Map<string, AirtableRecord>,
  ctx: { hold: Set<string>; include: Set<string>; attach: Set<string>; specs: readonly CollectionSpec[]; by: string },
): Promise<FileResult> {
  const spec = ctx.specs.find((s) => s.kind === p.kind)!
  const base = { attachmentId: p.attachmentId, recordId: p.recordId, kind: p.kind, dryRunId: dry.id, by: ctx.by }
  const fail = async (outcome: "failed" | "skipped", reason: string, unit?: PlanUnit): Promise<FileResult> => {
    await deps.ledger.set(p.attachmentId, {
      ...base, status: outcome, reason, filename: unit?.filename ?? "", contentType: unit?.type ?? "", size: unit?.size ?? 0,
      oldUrls: unit ? oldUrlsOf(unit.slots) : [], at: deps.now(),
    })
    return { attachmentId: p.attachmentId, filename: unit?.filename ?? "", outcome, reason }
  }

  // The plan again, on this file's documents as they are now and its record as Airtable has it now.
  const docs = (await Promise.all(p.docIds.map(async (id) => ({ id, data: await deps.readDoc(spec.collection, id) }))))
    .filter((d): d is { id: string; data: Record<string, unknown> } => !!d.data)
  const plan = buildPlan({ docs: { [p.kind]: docs }, records, hold: ctx.hold, include: ctx.include, attach: ctx.attach, specs: [spec] })
  const unit = plan.units.find((u) => u.attachmentId === p.attachmentId)
  const duplicates = plan.units.filter((u) => u.duplicateOf === p.attachmentId)
  if (!unit) {
    const prior = await deps.ledger.get(p.attachmentId)
    const refused = plan.attachRefused.find((r) => r.attachmentId === p.attachmentId)
    // An attached file is finished only if its vendor's list holds it (a deleted vendor document holds nothing).
    const listed = (d: { data: Record<string, unknown> }) => {
      const list = d.data[ATTACH_TARGET.field]
      return Array.isArray(list) && list.some((item) => holdsAttachment(item, prior!.newUrl!, p.attachmentId))
    }
    if (prior?.newUrl && (!refused || docs.some(listed))) {
      // An earlier batch uploaded it and every link already holds the new URL; only the ledger's last step was missed.
      await deps.ledger.set(p.attachmentId, { ...prior, status: "done", reason: "every link already held the new URL", at: deps.now() })
      return { attachmentId: p.attachmentId, filename: prior.filename, outcome: "reused", newUrl: prior.newUrl, reason: "already finished" }
    }
    if (refused) {
      const reason = `can no longer be attached: ${refused.reason}`
      if (!prior?.newUrl) return fail("skipped", reason)
      // Uploaded by an earlier batch but never appended: the ledger keeps the Blob copy's URL.
      await deps.ledger.set(p.attachmentId, { ...prior, status: "skipped", reason, at: deps.now() })
      return { attachmentId: p.attachmentId, filename: prior.filename, outcome: "skipped", newUrl: prior.newUrl, reason }
    }
    return fail("skipped", records.has(p.recordId) ? "no link holds its Airtable URL any more" : "the Airtable record is gone")
  }
  if (unit.action !== "upload") return fail("skipped", `now classified ${unit.action}: ${unit.reason}`, unit)
  const fresh: AirtableAttachment | undefined = records.get(p.recordId)?.fields[unit.airtableField]?.find((a) => a.id === p.attachmentId)
  if (!fresh) return fail("skipped", "the attachment is no longer in Airtable", unit)

  const slots = [...unit.slots, ...duplicates.flatMap((d) => d.slots.map((s) => ({ ...s, duplicateOf: d.attachmentId })))]
  const oldUrls = oldUrlsOf(slots)
  const entry = (status: LedgerStatus, extra: Partial<LedgerEntry>): LedgerEntry => ({
    ...base, status, filename: unit.filename, contentType: unit.type, size: unit.size, oldUrls, at: deps.now(), ...extra,
  })

  let newUrl: string
  let pathname: string
  let sha: string
  let outcome: "rehosted" | "reused" = "rehosted"
  try {
    const prior = await deps.ledger.get(p.attachmentId)
    if (prior?.newUrl && prior.sha256 && prior.pathname) {
      // Uploaded and checked before; the links were not all written. Read it back again before using it.
      const back = await deps.blob.read(prior.newUrl)
      if (deps.sha256(back) !== prior.sha256) return fail("failed", "the earlier upload no longer reads back the same", unit)
      ;[newUrl, pathname, sha, outcome] = [prior.newUrl, prior.pathname, prior.sha256, "reused"]
    } else {
      const source = await deps.download(fresh.url)
      sha = deps.sha256(source)
      // A crash after an upload and before its ledger entry leaves the bytes at this file's path: reuse them, never twice.
      let leftover: { url: string; pathname: string } | null = null
      for (const b of await deps.blob.find(blobPathPrefix(unit))) {
        if (b.size === source.byteLength && equal(await deps.blob.read(b.url), source)) {
          leftover = b
          break
        }
      }
      if (leftover) {
        ;[newUrl, pathname, outcome] = [leftover.url, leftover.pathname, "reused"]
      } else {
        const put = await deps.blob.put(blobPath(unit), source, fresh.type || unit.type)
        const back = await deps.blob.read(put.url)
        if (!equal(back, source)) return fail("failed", "the upload did not read back the same bytes; no link changed", unit)
        ;[newUrl, pathname] = [put.url, put.pathname]
      }
    }
    await deps.ledger.set(p.attachmentId, entry("uploaded", { newUrl, pathname, sha256: sha }))
  } catch (e) {
    return fail("failed", e instanceof Error ? e.message : "upload failed", unit)
  }

  const results: NonNullable<LedgerEntry["slots"]> = []
  try {
    for (const s of slots) results.push({ ...s, result: s.append ? await deps.append(s, newUrl) : await deps.rewrite(s, newUrl) })
  } catch (e) {
    await deps.ledger.set(p.attachmentId, entry("uploaded", { newUrl, pathname, sha256: sha, slots: results, reason: "a link write failed; re-run to finish" }))
    return { attachmentId: p.attachmentId, filename: unit.filename, outcome: "failed", newUrl, reason: e instanceof Error ? e.message : "link write failed" }
  }
  await deps.ledger.set(p.attachmentId, entry("done", { newUrl, pathname, sha256: sha, slots: results }))
  return {
    attachmentId: p.attachmentId, filename: unit.filename, outcome, newUrl,
    links: results.map(({ collection, docId, field, index, result }) => ({ collection, docId, field, index, result })),
  }
}

// Moving a record into the Lookup and restoring it (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The
// Lookup"). The primitives the Cleanup screen's Move, the Lookup's Restore and TSK-116's connector remove all call;
// no route calls them yet (TSK-117 PR B adds the screens). Against the CoreStore interface, so tested without
// Firestore (lib/__tests__/core-model-lookup.test.ts).
//
//   - Only a stored record the viewer may see moves; one already in the Lookup is refused (409), and a restore of one
//     that is not is refused too. The mark itself is set and cleared in one transaction on its own read
//     (CoreStore.setLookupMark), so two people moving the same record cannot both win.
//   - Nothing is deleted. The record keeps its id, email or domain claims and history. Links a person chose to end
//     with the move are marked inactive and their values kept in the mark (`before.ended_links`), so a restore
//     reopens exactly those.
//   - Every move and restore writes a `record_edit` Activity (who, when, why, the run), triaged at once so it never
//     reaches the inbox.

import type { Affiliation, LookupEndedLink, LookupMark, LookupReason, LookupVia, Organization, Person } from "@/types/core-model"
import { LOOKUP_REASONS, LOOKUP_VIAS } from "@/types/core-model"
import { isInLookup, normalizeArchivedMark } from "./lookup-mark"
import { CoreRuleError, type CoreStore } from "./service"
import { canSee, effectiveVisibility, type VisibilityViewer } from "./visibility"

export type LookupKind = "person" | "organization"

export interface LookupMoveInput {
  kind: LookupKind
  id: string
  reason: LookupReason
  via: LookupVia
  /** Who moved it: the signed-in person, or the person an assistant acts for. */
  actor: string
  viewer: VisibilityViewer
  /** The Cleanup run this move belongs to, so a run can be undone as one. */
  run_id?: string
  /** The assistant that carried out a person's request (TSK-116's connector remove). */
  assistant?: string
  /** Active links touching this record to end with the move. Each must touch it. */
  endLinks?: Affiliation[]
  /** Text to keep on the record as a note, e.g. the phone's company field when it was the founder's note. */
  note?: string
  now?: () => string
}

export interface LookupRestoreInput {
  kind: LookupKind
  id: string
  actor: string
  viewer: VisibilityViewer
  via: LookupVia
  run_id?: string
  assistant?: string
  now?: () => string
}

type LookupRecord = Person | Organization

async function readRecord(store: CoreStore, kind: LookupKind, id: string): Promise<LookupRecord | null> {
  return kind === "person" ? store.getPerson(id) : store.getOrganization(id)
}

/** The record, if the viewer may act on it. Anything they may not see reads as not found, saying nothing about it. */
async function visibleRecord(store: CoreStore, kind: LookupKind, id: string, viewer: VisibilityViewer): Promise<LookupRecord> {
  const record = id ? await readRecord(store, kind, id) : null
  if (!record || !canSee(record, viewer)) throw new CoreRuleError("Not found", 404, "not_found")
  if (record.merged_into) throw new CoreRuleError("That record was merged into another; move the one it was merged into.", 409, "merged")
  return record
}

function contactOf(kind: LookupKind, record: LookupRecord) {
  return kind === "person" ? { name: record.name, email: (record as Person).emails[0] } : { company: record.name }
}

async function logEdit(
  store: CoreStore,
  kind: LookupKind,
  record: LookupRecord,
  at: string,
  actor: string,
  summary: string,
  change: { field: string; before: unknown; after: unknown }[],
): Promise<string> {
  const activity = await store.createActivity({
    type: "record_edit",
    source: "manual",
    occurred_at: at,
    contact: contactOf(kind, record),
    person_id: kind === "person" ? record.id : undefined,
    organization_id: kind === "organization" ? record.id : undefined,
    summary,
    // Firestore refuses `undefined`; a missing value is kept as null.
    change: change.map((c) => ({ field: c.field, before: c.before ?? null, after: c.after ?? null, winner: "crm" as const })),
    visibility: effectiveVisibility(record),
    created_by: actor,
  })
  await store.recordTriage({ id: activity.id, decision: "save", by: actor, at, person_id: kind === "person" ? record.id : undefined })
  return activity.id
}

const REASON_WORDS: Record<LookupReason, string> = {
  "not-tied": "not tied to a business",
  personal: "a personal contact",
  "phone-note": "made from a note on the phone",
  removed: "removed",
  marked: "marked by hand",
}

/** Move a stored record into the Lookup. Returns the mark as written. */
export async function moveToLookup(store: CoreStore, input: LookupMoveInput): Promise<LookupMark> {
  if (!LOOKUP_REASONS.includes(input.reason)) throw new CoreRuleError("Unknown reason for the Lookup.", 400, "bad_reason")
  if (!LOOKUP_VIAS.includes(input.via)) throw new CoreRuleError("Unknown way into the Lookup.", 400, "bad_via")
  if (!input.actor) throw new CoreRuleError("A move needs who made it.", 400)
  const record = await visibleRecord(store, input.kind, input.id, input.viewer)
  if (isInLookup(record)) throw new CoreRuleError("That record is already in the Lookup.", 409, "already_in_lookup")
  const at = (input.now ?? (() => new Date().toISOString()))()

  const ended: LookupEndedLink[] = []
  for (const link of input.endLinks ?? []) {
    const touches = input.kind === "person" ? link.person_id === record.id : link.organization_id === record.id
    if (!touches) throw new CoreRuleError("A link to end must touch the record being moved.", 400, "bad_link")
    if (link.active === false || ended.some((e) => e.id === link.id)) continue
    ended.push({
      id: link.id,
      person_id: link.person_id,
      organization_id: link.organization_id,
      role: link.role,
      ...(link.title ? { title: link.title } : {}),
    })
  }

  // The note is written before the mark, because the mark names it (`before.note_activity_id`). If two people move the
  // same record at once, the losing move is refused at setLookupMark below and its note stays, a saved note on the
  // record that no mark names. Accepted for now (review of next-434media#424): nothing is lost or hidden by it. PR B may
  // instead write the note after the mark and add its id to the mark.
  const note = (input.note ?? "").trim()
  let noteActivityId: string | undefined
  if (note) {
    const activity = await store.createActivity({
      type: "note",
      source: "manual",
      occurred_at: at,
      contact: contactOf(input.kind, record),
      person_id: input.kind === "person" ? record.id : undefined,
      organization_id: input.kind === "organization" ? record.id : undefined,
      summary: "Kept as a note when this moved to the Lookup",
      body: note,
      visibility: effectiveVisibility(record),
      created_by: input.actor,
    })
    await store.recordTriage({ id: activity.id, decision: "save", by: input.actor, at, person_id: input.kind === "person" ? record.id : undefined })
    noteActivityId = activity.id
  }

  const mark: LookupMark = {
    at,
    by: input.actor,
    reason: input.reason,
    via: input.via,
    ...(input.run_id ? { run_id: input.run_id } : {}),
    ...(input.assistant ? { assistant: input.assistant } : {}),
    before: { ended_links: ended, ...(noteActivityId ? { note_activity_id: noteActivityId } : {}) },
  }
  // The decisive write, refused on its own read if someone else moved it first.
  await store.setLookupMark(input.kind, record.id, mark)
  // Links end after the mark. If a write fails part-way, the mark lists a link that is still active: the record is out
  // of the CRM either way (the view filter hides links that touch a Lookup record), and a restore setting it active
  // again changes nothing.
  for (const link of ended) await store.updateAffiliation(link.id, { active: false })
  await logEdit(store, input.kind, record, at, input.actor, `Moved to the Lookup: ${REASON_WORDS[input.reason]}`, [
    { field: "archived", before: null, after: { reason: input.reason, via: input.via, run_id: input.run_id ?? null, ended_links: ended.length } },
  ])
  return mark
}

/** Restore a record from the Lookup to the CRM: the mark is cleared and the links its move ended are reopened. */
export async function restoreFromLookup(store: CoreStore, input: LookupRestoreInput): Promise<LookupRecord> {
  if (!LOOKUP_VIAS.includes(input.via)) throw new CoreRuleError("Unknown way out of the Lookup.", 400, "bad_via")
  if (!input.actor) throw new CoreRuleError("A restore needs who made it.", 400)
  const record = await visibleRecord(store, input.kind, input.id, input.viewer)
  const mark = normalizeArchivedMark(record.archived)
  if (!mark) throw new CoreRuleError("That record is not in the Lookup.", 409, "not_in_lookup")
  const at = (input.now ?? (() => new Date().toISOString()))()
  await store.setLookupMark(input.kind, record.id, null)
  for (const link of mark.before.ended_links) await store.updateAffiliation(link.id, { active: true })
  await logEdit(store, input.kind, record, at, input.actor, "Restored from the Lookup", [
    {
      field: "archived",
      before: { reason: mark.reason, via: mark.via, run_id: mark.run_id ?? null, at: mark.at, by: mark.by },
      after: { via: input.via, run_id: input.run_id ?? null, assistant: input.assistant ?? null, reopened_links: mark.before.ended_links.length },
    },
  ])
  const after = await readRecord(store, input.kind, record.id)
  return after ?? record
}

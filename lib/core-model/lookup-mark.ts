// On screen the Lookup is called the Removed list (TSK-217); code, stored values and routes keep the old name.
// The Lookup mark (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The Lookup"). The Lookup is not a
// second store: it is the `archived` mark on a Person or Organization, shared with TSK-116's remove. A marked record
// keeps its id, its email and domain claims, its links and its history, so nothing dangles, and it is out of every CRM view (lib/core-model/view-filter.ts).
//
// Pure, with no Firestore: the stores normalize the stored field through normalizeArchivedMark, and every reader asks
// isInLookup.

import type { AffiliationRole, LookupEndedLink, LookupMark, LookupReason, LookupRestoredBy, LookupVia } from "@/types/core-model"
import { AFFILIATION_ROLES, LOOKUP_REASONS, LOOKUP_VIAS } from "@/types/core-model"

/** True while a record is in the Lookup. A missing or unreadable mark is not a mark: the record stays in the CRM. */
export function isInLookup(record: { archived?: unknown } | null | undefined): boolean {
  return normalizeArchivedMark(record?.archived) !== undefined
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
const iso = (v: unknown): string | undefined => {
  if (typeof v === "string") return v.trim() || undefined
  // A Firestore Timestamp, without importing Firestore.
  if (v && typeof v === "object" && typeof (v as { toDate?: unknown }).toDate === "function") {
    return ((v as { toDate(): Date }).toDate()).toISOString()
  }
  return undefined
}

function normalizeEndedLink(raw: unknown): LookupEndedLink | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.id)
  const person_id = str(r.person_id)
  const organization_id = str(r.organization_id)
  if (!id || !person_id || !organization_id) return null
  const role = (AFFILIATION_ROLES.includes(r.role as AffiliationRole) ? r.role : "works_at") as AffiliationRole
  return { id, person_id, organization_id, role, ...(str(r.title) ? { title: str(r.title) } : {}) }
}

/**
 * The stored `archived` field as a mark, or undefined. A mark needs its time, who set it and a known reason; anything
 * less reads as no mark, because a half-written mark must never hide a record nobody chose to move.
 */
export function normalizeArchivedMark(raw: unknown): LookupMark | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Record<string, unknown>
  const at = iso(r.at)
  const by = str(r.by)
  const reason = LOOKUP_REASONS.includes(r.reason as LookupReason) ? (r.reason as LookupReason) : undefined
  if (!at || !by || !reason) return undefined
  const via = (LOOKUP_VIAS.includes(r.via as LookupVia) ? r.via : "admin") as LookupVia
  const before = r.before && typeof r.before === "object" ? (r.before as Record<string, unknown>) : {}
  const ended = Array.isArray(before.ended_links) ? before.ended_links.map(normalizeEndedLink).filter((l): l is LookupEndedLink => Boolean(l)) : []
  return {
    at,
    by,
    reason,
    via,
    ...(str(r.run_id) ? { run_id: str(r.run_id) } : {}),
    ...(str(r.assistant) ? { assistant: str(r.assistant) } : {}),
    before: { ended_links: ended, ...(str(before.note_activity_id) ? { note_activity_id: str(before.note_activity_id) } : {}) },
  }
}

/** The stored `restored_by_run` field, or undefined. Without a readable mark it is no stamp: there is nothing to put back. */
export function normalizeRestoredBy(raw: unknown): LookupRestoredBy | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Record<string, unknown>
  const run_id = str(r.run_id)
  const at = iso(r.at)
  const mark = normalizeArchivedMark(r.mark)
  return run_id && at && mark ? { run_id, at, mark } : undefined
}

/** A mark a person chose (removed the record, or marked it Move): no plan brings that record back, only a person does. */
export function isPersonsChoice(mark: Pick<LookupMark, "reason">): boolean {
  return mark.reason === "removed" || mark.reason === "marked"
}

/**
 * The records whose decisions intake reads (lib/agent/intake-server.ts, readDecisionMemory). A record in the Lookup still
 * counts, deliberately: a decision someone made about a person or their company (say no, never write to them) must hold
 * after the record moves, or a move would quietly undo it. Only the decisions are read; the record is never shown.
 */
export function decisionSubjects(
  person: { id: string; archived?: unknown } | null,
  organization: { id: string; archived?: unknown } | null,
): Array<{ kind: "person" | "organization"; id: string; in_lookup: boolean }> {
  return [
    ...(person ? [{ kind: "person" as const, id: person.id, in_lookup: isInLookup(person) }] : []),
    ...(organization ? [{ kind: "organization" as const, id: organization.id, in_lookup: isInLookup(organization) }] : []),
  ]
}

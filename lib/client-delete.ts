/**
 * Whether a client may be hard-deleted (M13, 2026-12-09 review). Pure.
 *
 * A client is referenced by tasks (`client_id` / `opportunity_id`), by child opportunities (`client_id`), by the lead
 * it was converted from (`converted_to_client_id`) and by core-model records (`legacy_refs`). Deleting it while any of
 * those exist leaves them dangling, and a converted lead could never be converted again. The delete is refused
 * instead: no cascade, nothing else is touched. The counts tell the person what to move or close first.
 */
export interface ClientDependents {
  tasks: number
  opportunities: number
  leads: number
  coreRecords: number
  /** Deals point at it that this person may not see (lib/deal-owners.ts): said without a kind or a number. */
  hidden?: boolean
}

const LABELS: Array<["tasks" | "opportunities" | "leads" | "coreRecords", string, string]> = [
  ["tasks", "task", "tasks"],
  ["opportunities", "opportunity", "opportunities"],
  ["leads", "converted lead", "converted leads"],
  ["coreRecords", "People or Organizations record", "People or Organizations records"],
]

/** Null when the client may be deleted; otherwise the reason, naming what still points at it. */
export function clientDeleteRefusal(d: ClientDependents): string | null {
  const parts = LABELS.filter(([k]) => d[k] > 0).map(([k, one, many]) => `${d[k]} ${d[k] === 1 ? one : many}`)
  if (d.hidden) parts.push("other records")
  if (parts.length === 0) return null
  return `This client can't be deleted while records still point at it: ${parts.join(", ")}. Move or close those first, or archive it (or set its status to inactive or churned) instead.`
}

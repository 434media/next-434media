import { FieldValue } from "firebase-admin/firestore"
import { getDb } from "../firebase-admin"
import { dayOf, type CallTokens } from "./cost"
import { propertyKey, type DaySpend } from "./budget"
import { UnrecordedCosts } from "./unrecorded-costs"

/**
 * Where model-call costs are kept (434 build sequence V1 item 2, Foundation A: "Cost per task recorded from day one").
 *
 *  - `ai_call_costs/<auto>`: one record per call. Task, kind, property and skill (ids, never names or addresses), the
 *    model, token counts, the Gateway's billed figure, the list estimate and when its price was read. No prompt and no
 *    answer: the ledger stores ids and figures, never message bodies (build plan v3, the ledger ruling).
 *  - `ai_cost_daily/<YYYY-MM-DD>`: the day's running totals, global and by property, which the budget check reads.
 *    One small document a day, incremented in place.
 *
 * Cost by task is a query on `ai_call_costs` by `task`; the console (V1 item 4) shows it by task, property and day.
 */
export const AI_CALL_COSTS_COLLECTION = "ai_call_costs"
export const AI_COST_DAILY_COLLECTION = "ai_cost_daily"

export interface CallCostRecord {
  at: string
  task: string
  kind: string
  property?: string
  skill?: string
  /** The chain's first task, set only when it is not `task` (a task another task started). */
  root?: string
  model: string
  /** The provider the Gateway routed to, when it said. */
  provider?: string
  tokens: CallTokens
  billedUsd?: number
  listUsd?: number
  priceCheckedAt?: string
  /**
   * The figure the budget counts: billed when the Gateway reported it, else the list estimate, else a conservative
   * estimate (countedUsd in lib/engine/cost.ts), never 0 for an unknown cost.
   */
  usd: number
  /** Set when `usd` is a conservative estimate: no price for the tokens, or no usage reported at all. */
  estimate?: "no_price" | "no_usage"
  error?: string
}


/**
 * Calls whose ledger write failed (review 2026-12-09, M9: a failed write was dropped, so every cap read low). They are
 * kept on this server instance, written again before the next call's record, and counted by readDaySpend meanwhile, so
 * the daily guard on this instance still sees them.
 */
export const unrecordedCosts = new UnrecordedCosts()

/**
 * Stores one call, after any earlier call whose write failed. Never throws: a ledger write that fails must not fail the
 * work it records. A record whose write fails is tried twice more, then kept in unrecordedCosts.
 */
export async function recordCallCost(rec: CallCostRecord): Promise<void> {
  for (const earlier of unrecordedCosts.take()) await writeWithRetry(earlier)
  await writeWithRetry(rec)
}

async function writeWithRetry(rec: CallCostRecord): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await writeCallCost(rec)
      return
    } catch (e) {
      if (attempt === 3) {
        unrecordedCosts.add(rec)
        console.error("[engine:cost] Failed to record a call's cost (task %s, %s); kept to retry and counted meanwhile:", rec.task, rec.model, e)
      }
    }
  }
}

async function writeCallCost(rec: CallCostRecord): Promise<void> {
  const db = getDb()
  const day = db.collection(AI_COST_DAILY_COLLECTION).doc(dayOf(new Date(rec.at)))
  const batch = db.batch()
  batch.create(db.collection(AI_CALL_COSTS_COLLECTION).doc(), JSON.parse(JSON.stringify(rec)))
  batch.set(
    day,
    {
      totalUsd: FieldValue.increment(rec.usd),
      calls: FieldValue.increment(1),
      ...(rec.property ? { byProperty: { [propertyKey(rec.property)]: FieldValue.increment(rec.usd) } } : {}),
      updatedAt: rec.at,
    },
    { merge: true },
  )
  await batch.commit()
}

/**
 * What a task's chain has spent: the root's own calls (`task` = root) plus every call made by a task under it (`root` =
 * root, which is set only when it differs from `task`, so no call is counted twice). Two equality queries on single
 * fields, served by Firestore's automatic indexes. Throws when the records cannot be read; the caller fails closed.
 */
export async function readTaskSpend(root: string): Promise<number> {
  const col = getDb().collection(AI_CALL_COSTS_COLLECTION)
  const [own, under] = await Promise.all([col.where("task", "==", root).select("usd").get(), col.where("root", "==", root).select("usd").get()])
  let total = 0
  for (const d of [...own.docs, ...under.docs]) {
    const usd = d.get("usd")
    if (typeof usd === "number" && Number.isFinite(usd)) total += usd
  }
  return total
}

/**
 * The cost records since `since` (ISO), only the fields a spend sum needs. One range query on `at`, served by
 * Firestore's automatic single-field index; the caller filters by kind. Throws when the records cannot be read; the
 * caller fails closed.
 */
export async function readCallCostsSince(since: string): Promise<{ kind?: unknown; at?: unknown; usd?: unknown }[]> {
  const snap = await getDb().collection(AI_CALL_COSTS_COLLECTION).where("at", ">=", since).select("kind", "at", "usd").get()
  return snap.docs.map((d) => ({ kind: d.get("kind"), at: d.get("at"), usd: d.get("usd") }))
}

/**
 * Today's spend as the ledger has it. When the ledger cannot be read, the error is thrown: the guard then refuses the
 * call, because a budget that cannot be checked is not a budget (fails closed).
 */
export async function readDaySpend(at = new Date()): Promise<DaySpend> {
  const snap = await getDb().collection(AI_COST_DAILY_COLLECTION).doc(dayOf(at)).get()
  const d = (snap.exists ? snap.data() : {}) as { totalUsd?: unknown; byProperty?: Record<string, unknown> }
  const byProperty: Record<string, number> = {}
  for (const [k, v] of Object.entries(d.byProperty ?? {})) if (typeof v === "number") byProperty[k] = v
  return unrecordedCosts.addTo({ totalUsd: typeof d.totalUsd === "number" ? d.totalUsd : 0, byProperty }, dayOf(at))
}

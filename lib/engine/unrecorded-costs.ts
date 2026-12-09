import { dayOf } from "./cost"
import { propertyKey, type DaySpend } from "./budget"
import type { CallCostRecord } from "./cost-ledger"

/**
 * Model-call costs whose ledger write failed (review 2026-12-09, M9). Pure and in memory: lib/engine/cost-ledger.ts
 * keeps one per server instance, writes its records again before the next call's record, and adds them to the day's
 * spend the guard reads, so a failed write never makes the caps read low on that instance. Bounded: past MAX the oldest
 * record is dropped from the retry, but its dollars stay counted for its day.
 */
export class UnrecordedCosts {
  static readonly MAX = 500
  private records: CallCostRecord[] = []
  /** Dollars of records dropped from the retry, by day and property, still counted. */
  private dropped = new Map<string, DaySpend>()

  add(rec: CallCostRecord): void {
    this.records.push(rec)
    while (this.records.length > UnrecordedCosts.MAX) {
      const old = this.records.shift()!
      const day = dayOf(new Date(old.at))
      this.dropped.set(day, add(this.dropped.get(day) ?? { totalUsd: 0, byProperty: {} }, old))
    }
  }

  /** The records to write again; they leave the queue (a failure puts them back through add). */
  take(): CallCostRecord[] {
    const out = this.records
    this.records = []
    return out
  }

  get size(): number {
    return this.records.length
  }

  /** The day's spend with the unrecorded calls of that day added. */
  addTo(spend: DaySpend, day: string): DaySpend {
    let out: DaySpend = { totalUsd: spend.totalUsd, byProperty: { ...spend.byProperty } }
    for (const r of this.records) if (dayOf(new Date(r.at)) === day) out = add(out, r)
    const d = this.dropped.get(day)
    if (d) {
      out.totalUsd += d.totalUsd
      for (const [k, v] of Object.entries(d.byProperty)) out.byProperty[k] = (out.byProperty[k] ?? 0) + v
    }
    return out
  }
}

function add(s: DaySpend, r: Pick<CallCostRecord, "usd" | "property">): DaySpend {
  const byProperty = { ...s.byProperty }
  if (r.property) byProperty[propertyKey(r.property)] = (byProperty[propertyKey(r.property)] ?? 0) + r.usd
  return { totalUsd: s.totalUsd + r.usd, byProperty }
}

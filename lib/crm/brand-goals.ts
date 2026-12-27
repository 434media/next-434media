// What counts towards a brand's yearly goal. Pure, so it is tested (lib/__tests__/brand-goals.test.ts). The goals are the
// founder's alone, and his page adds up the deals it holds with these. A person's own goal will count its wins the same way
// (`isWinThisYear`), over the deals that are theirs (lib/deal-owners.ts `isTheirDeal`).
//
// A goal is a yearly target, so only this year's wins count towards it. Both goal cards (the Pipeline tab's bar and the
// Dashboard's) used to add up every win ever recorded. A win is dated by when it was archived, else by its last update:
// a deal record holds no close date. The year is 434's, in Central time.

const CENTRAL = "America/Chicago"

export interface GoalDeal {
  brand?: string
  is_opportunity?: boolean
  disposition?: string
  pitch_value?: number
  archived_at?: string
  updated_at?: string
}

export interface GoalBrands {
  brand: string
  /** Set when one goal covers several brands. */
  includedBrands?: readonly string[]
}

export function matchesBrandGoal(brand: string | undefined, goal: GoalBrands): boolean {
  if (!brand) return false
  return goal.includedBrands && goal.includedBrands.length > 0 ? goal.includedBrands.includes(brand) : brand === goal.brand
}

/** The Central-time year of a stored date, or null when it holds none. A bare date (2027-01-01) is that calendar day. */
export function centralYear(date: string | Date | undefined): number | null {
  if (!date) return null
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)) return Number(date.slice(0, 4))
  const at = new Date(date)
  if (Number.isNaN(at.getTime())) return null
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: CENTRAL, year: "numeric" }).format(at))
}

/** Whether a deal is a win of the current Central-time year. */
export function isWinThisYear(deal: GoalDeal, now: Date = new Date()): boolean {
  if (!deal.is_opportunity || deal.disposition !== "closed_won") return false
  const year = centralYear(deal.archived_at) ?? centralYear(deal.updated_at)
  return year !== null && year === centralYear(now)
}

/** How much of a goal is won, in percent: 100 once it is reached. */
export function goalPercent(won: number, annualGoal: number): number {
  return Math.min(100, (won / annualGoal) * 100)
}

/** What a goal's brands have won this year. */
export function wonThisYear(deals: readonly GoalDeal[], goal: GoalBrands, now: Date = new Date()): number {
  return deals.filter((d) => matchesBrandGoal(d.brand, goal) && isWinThisYear(d, now)).reduce((sum, d) => sum + (d.pitch_value || 0), 0)
}

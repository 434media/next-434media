import type { BrandGoal } from "../components/crm/types"
import { canMakeDeals } from "./auth"
import { goalPercent, isWinThisYear, matchesBrandGoal, wonThisYear } from "./crm/brand-goals"
import { seesEveryAmount, totalForViewer } from "./deal-amounts"
import { getEffectiveBrandGoals } from "./firestore-brand-goals"
import { getClients } from "./firestore-crm"
import type { User } from "./session-cookie"

/**
 * Each brand's yearly goal, with its progress for the people allowed to make deals (TSK-179; founder, 2026-12-27: without
 * it staff "would not be able to understand how close they were to an overall goal").
 *
 * `progress` is added only for a holder of the deals permission (lib/auth.ts canMakeDeals), and is worked out here, on the
 * server, from every win of the year: the whole percent of the goal won, and what the holder's own deals won, left out
 * when they won none. Nobody else's amount and no dollar total for the brand is sent. Everyone else is sent the goals
 * alone, as before, a super admin or an owner without the grant included. So is the founder, whose page adds up the deals
 * it holds.
 *
 * The deals are read `strict`: when they cannot be read this throws, rather than answer that nothing has been won.
 */
export async function goalsForViewer(session: User, now: Date = new Date()): Promise<BrandGoal[]> {
  const goals = await getEffectiveBrandGoals()
  if (seesEveryAmount(session) || !(await canMakeDeals(session.email))) return goals
  const deals = await getClients({ strict: true })
  return goals.map((goal) => {
    const wins = deals.filter((deal) => matchesBrandGoal(deal.brand, goal) && isWinThisYear(deal, now))
    const own = totalForViewer(wins, session, (deal) => deal.pitch_value)
    return {
      ...goal,
      progress: {
        percent_won: Math.round(goalPercent(wonThisYear(deals, goal, now), goal.annualGoal)),
        ...(own === undefined ? {} : { own_won: own }),
      },
    }
  })
}

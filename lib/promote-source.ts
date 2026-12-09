/**
 * The lead source a promotion from an audience list may carry (master 5.3; JUR-1, JUR-2: "`partner` leads count as
 * cold"; on a cold lead, source, country and location are locked).
 *
 * - With no override, the collection's natural source.
 * - An override must be a known lead source, and only a full admin may set one (security log ADM-5).
 * - A cold natural source (a partner list) may be overridden only to another cold source. Relabelling it warm would
 *   take it out of the US-only cold gate (`coldOutreachGateForLead`) and out of the cold-field lock.
 *
 * Pure.
 */
import { COLD_LEAD_SOURCES } from "./prospecting/scorer"
import type { LeadSource } from "../types/crm-types"

export const AUDIENCE_COLLECTIONS = ["partner_list_members", "event_registrations", "email_signups", "contact_forms"] as const
export type AudienceCollection = (typeof AUDIENCE_COLLECTIONS)[number]

export const COLLECTION_DEFAULT_SOURCE: Record<AudienceCollection, LeadSource> = {
  partner_list_members: "partner",
  event_registrations: "event",
  email_signups: "newsletter",
  contact_forms: "web",
}

/** Every value of `LeadSource` (types/crm-types.ts). The type check below keeps the two in step. */
export const LEAD_SOURCES = ["event", "web", "manual", "newsletter", "referral", "partner", "social", "prospected"] as const satisfies readonly LeadSource[]
type MissingSource = Exclude<LeadSource, (typeof LEAD_SOURCES)[number]>
const _allSourcesListed: MissingSource extends never ? true : never = true
void _allSourcesListed

export type PromoteSourceDecision = { source: LeadSource } | { error: string; status: 400 | 403 }

export function resolvePromoteSource(collection: AudienceCollection, override: unknown, fullAdmin: boolean): PromoteSourceDecision {
  const natural = COLLECTION_DEFAULT_SOURCE[collection]
  if (override === undefined || override === null || override === "" || override === natural) return { source: natural }
  if (!fullAdmin) return { error: "Only a full admin can change the source of promoted leads.", status: 403 }
  if (typeof override !== "string" || !(LEAD_SOURCES as readonly string[]).includes(override)) {
    return { error: `overrideSource must be one of: ${LEAD_SOURCES.join(", ")}`, status: 400 }
  }
  if (COLD_LEAD_SOURCES.has(natural) && !COLD_LEAD_SOURCES.has(override)) {
    return {
      error: `A ${natural} list is cold outreach and stays cold: it can be promoted only as ${[...COLD_LEAD_SOURCES].join(" or ")}.`,
      status: 400,
    }
  }
  return { source: override as LeadSource }
}

/** The sources the promote drawer offers for a collection: only cold ones when the list is cold. */
export function promoteSourceOptions(collection: AudienceCollection): readonly LeadSource[] {
  const natural = COLLECTION_DEFAULT_SOURCE[collection]
  return COLD_LEAD_SOURCES.has(natural) ? LEAD_SOURCES.filter((s) => COLD_LEAD_SOURCES.has(s)) : LEAD_SOURCES
}

/**
 * The follow-ups that are due, pure (TSK-164; lib/ask/server.ts dueFollowups reads the records, this decides what is
 * listed). The 434 connector's `find` gives them to the founder's assistant, which names them in his daily brief.
 *
 * Listed: every open deal, client and lead whose next follow-up date is today or past, the oldest first. A record is
 * listed whoever it is assigned to, and when it is assigned to nobody. The owner is given as stored: a name, or an
 * address on a lead that prospecting found. Today is San Antonio's day.
 *
 * Nothing is left out without a word, except what no assistant is told of (./people-find.ts): a contact the founder
 * marked personal, someone in the Lookup, and a private company. No amount is given.
 */
import type { ClientRecord, Lead } from "../../types/crm-types"
import type { CoreView } from "../core-model/assemble"
import { agentMayUse, companyIsPrivate, type VisibilityViewer } from "../core-model/visibility"
import { centralDay, hasOwner, isRealDay } from "../task-rule"

/** The most rows one answer lists. The rest are counted. */
export const FOLLOWUPS_LIMIT = 100

export interface DueFollowup {
  kind: "deal" | "client" | "lead"
  id: string
  /** Its short reference, OPP-1045, when it has one. */
  ref: string | null
  name: string
  company: string | null
  /** A deal's stage, a client's or a lead's status. */
  stage: string
  due: string
  days_overdue: number
  /** As stored, a name or an address; null when it is nobody's. */
  assigned_to: string | null
}

export interface DueFollowups {
  today: string
  total_due: number
  /** Due, and past FOLLOWUPS_LIMIT. */
  left_out: number
  /** Open records whose follow-up date is not a day the calendar has, so it cannot be told whether they are due. */
  unreadable_dates: number
  notice?: string
  followups: DueFollowup[]
}

type Records = Pick<CoreView, "people" | "organizations">
export interface FollowupSource {
  /** The deals the viewer may see, and the client accounts not in the Lookup. */
  clients: readonly ClientRecord[]
  leads: readonly Lead[]
  /** The CRM and the Lookup, as this viewer may see them: who a lead or a client is. */
  view: Records
  lookup: Records
}

const refsOf = (records: readonly { legacy_refs: { collection: string; id: string }[] }[]) => new Set(records.flatMap((r) => r.legacy_refs.map((x) => `${x.collection}/${x.id}`)))
const CLOSED_LEAD: ReadonlySet<string> = new Set(["converted", "archived"])

export function dueFollowups(from: FollowupSource, viewer: VisibilityViewer, now: string | Date): DueFollowups {
  const today = centralDay(now)
  const personal = refsOf([...from.view.people, ...from.lookup.people].filter((p) => !agentMayUse(p, "read", viewer)))
  const inLookup = refsOf(from.lookup.people)
  const privateCompanies = refsOf([...from.view.organizations, ...from.lookup.organizations].filter((o) => companyIsPrivate(o) || !agentMayUse(o, "read", viewer)))
  const due: DueFollowup[] = []
  let unreadable = 0

  const add = (stored: string | undefined, row: Omit<DueFollowup, "due" | "days_overdue" | "assigned_to">, owner: string | undefined) => {
    if (!stored) return
    const day = String(stored).slice(0, 10)
    if (!isRealDay(day)) unreadable++
    else if (day <= today) due.push({ ...row, due: day, days_overdue: Math.round((Date.parse(today) - Date.parse(day)) / 86_400_000), assigned_to: hasOwner(owner) ? owner.trim() : null })
  }

  for (const c of from.clients) {
    if (c.is_archived || c.disposition === "closed_won" || c.disposition === "closed_lost") continue
    const company = c.company_name || c.name || null
    if (c.is_opportunity) {
      add(c.next_followup_date, { kind: "deal", id: c.id, ref: c.ref ?? null, name: c.title || company || "Untitled deal", company, stage: c.disposition ?? "discovery" }, c.assigned_to)
      continue
    }
    // An account with no company is named by its contact.
    const at = `crm_clients/${c.id}`
    if (privateCompanies.has(at) || (!c.company_name && personal.has(at))) continue
    add(c.next_followup_date, { kind: "client", id: c.id, ref: c.ref ?? null, name: company ?? "Unnamed client", company, stage: c.status }, c.assigned_to)
  }
  for (const l of from.leads) {
    const at = `leads/${l.id}`
    if (CLOSED_LEAD.has(l.status) || personal.has(at) || inLookup.has(at)) continue
    add(l.next_followup_date, { kind: "lead", id: l.id, ref: null, name: l.name || l.email || "Unnamed lead", company: privateCompanies.has(at) ? null : l.company || null, stage: l.status }, l.assigned_to)
  }

  due.sort((a, b) => a.due.localeCompare(b.due))
  const followups = due.slice(0, FOLLOWUPS_LIMIT)
  const left = due.length - followups.length
  const notice = [
    left ? `${left} more are due and not listed here, none of them older than these. Say so.` : "",
    unreadable ? `${unreadable} open ${unreadable === 1 ? "record has" : "records have"} a follow-up date that cannot be read, so whether ${unreadable === 1 ? "it is" : "they are"} due is not known. Say so.` : "",
  ].filter(Boolean).join(" ")
  return { today, total_due: due.length, left_out: left, unreadable_dates: unreadable, ...(notice ? { notice } : {}), followups }
}

import "server-only"
import type { Activity, Person } from "@/types/core-model"
import { invalidateActivities, listActivities } from "@/lib/firestore-activities"
import { invalidatePeople, listPeople } from "@/lib/firestore-people"
import { trimStoredArrivals, withContactsLock } from "@/lib/google-contacts/server"
import type { PersonalDetail } from "./address-book"
import { PHONE_COMPANY_NOTE, phoneNotesOf, planContactTrim, trimContact, type ContactTrimInput } from "./contact-trim"
import { firestoreCoreStore } from "./firestore-store"
import { isInLookup } from "./lookup-mark"
import { CoreRuleError } from "./service"

/**
 * The founder's one-time trim of what the phone import already stored (his rule of 2026-12-28; ./contact-trim.ts decides
 * per Person). Behind app/api/admin/core/contact-trim: the preview counts and writes nothing; the trim takes the People it
 * is given, by id. Neither returns a value of anything it finds: names of fields, counts and ids only.
 */

export const TRIM_LIMIT = 100
const CONCURRENCY = 5

export interface TrimCounts {
  /** People holding something to take out, on the record or in its history. */
  to_trim: number
  /** How many of them hold each detail. */
  by_field: Partial<Record<PersonalDetail, number>>
  /** Those whose `notes` are the phone's, so a trim without `notes` removes them. */
  phone_notes: number
  /** Those keeping `notes` typed in the CRM. */
  crm_notes: number
  /** Old history entries that would lose a value. */
  history_entries: number
  /** Of those, notes a Cleanup move wrote from the phone's company field. */
  company_notes: number
  ids: string[]
  /** The ids behind `phone_notes`: read these first, to give the text worth keeping. */
  phone_note_ids: string[]
}

export interface TrimPreview {
  /** People in the CRM, and records merged into another. */
  people: TrimCounts
  absorbed: TrimCounts
  /** Records in the Lookup: left alone. A restore trims them. */
  in_lookup: number
  /** Phone arrivals still waiting in the inbox, stored with details from before the rule. */
  arrivals: number
}

const none = (): TrimCounts => ({ to_trim: 0, by_field: {}, phone_notes: 0, crm_notes: 0, history_entries: 0, company_notes: 0, ids: [], phone_note_ids: [] })

/** What the trim would take out now. Writes nothing. */
export async function previewContactTrim(): Promise<TrimPreview> {
  invalidatePeople()
  invalidateActivities()
  const [people, activities, arrivals] = await Promise.all([listPeople(), listActivities(), trimStoredArrivals(false)])
  const history = new Map<string, Activity[]>()
  for (const a of activities) if (a.person_id) history.set(a.person_id, [...(history.get(a.person_id) ?? []), a])
  const out: TrimPreview = { people: none(), absorbed: none(), in_lookup: 0, arrivals }
  for (const p of people) {
    if (isInLookup(p)) {
      out.in_lookup++
      continue
    }
    count(p.merged_into ? out.absorbed : out.people, p, history.get(p.id) ?? [])
  }
  return out
}

function count(counts: TrimCounts, person: Person, theirs: Activity[]) {
  const plan = planContactTrim(person, theirs, { actor: "", at: "" })
  if (!plan) return
  counts.to_trim++
  counts.ids.push(person.id)
  for (const d of plan.removed) counts.by_field[d] = (counts.by_field[d] ?? 0) + 1
  if (person.notes && phoneNotesOf(person, theirs).has(person.notes.trim())) {
    counts.phone_notes++
    counts.phone_note_ids.push(person.id)
  } else if (person.notes) counts.crm_notes++
  const companyNotes = new Set(theirs.filter((a) => a.summary === PHONE_COMPANY_NOTE).map((a) => a.id))
  counts.history_entries += plan.activities.length
  counts.company_notes += plan.activities.filter((a) => companyNotes.has(a.id)).length
}

/**
 * The trim's body: { people: [{ id, notes?, title? }] }, one to TRIM_LIMIT people, each once. Anything else is refused whole,
 * an unknown key included: a misspelled `notes` would otherwise read as "remove the note".
 */
export function trimRequest(body: Record<string, unknown>): ContactTrimInput[] {
  const bad = (message: string): never => {
    throw new CoreRuleError(`${message} Nothing was changed.`, 400)
  }
  const people = body.people
  if (Object.keys(body).some((k) => k !== "people") || !Array.isArray(people)) return bad("Send { people: [{ id, notes?, title? }] }.")
  if (!people.length || people.length > TRIM_LIMIT) bad(`Send 1 to ${TRIM_LIMIT} people at a time.`)
  const words = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.trim().length <= max
  const out = people.map((p: unknown, i): ContactTrimInput => {
    const row = `people[${i}]`
    if (!p || typeof p !== "object" || Array.isArray(p)) return bad(`${row} must be { id, notes?, title? }.`)
    const { id, notes, title, ...rest } = p as Record<string, unknown>
    if (Object.keys(rest).length) bad(`${row} has a key that is not id, notes or title.`)
    if (!words(id, 300) || (id as string).includes("/")) bad(`${row} needs an id.`)
    if (notes !== undefined && !words(notes, 20_000)) bad(`${row}.notes must be text; leave it out to remove the phone's note.`)
    if (title !== undefined && !words(title, 500)) bad(`${row}.title must be text; leave it out to keep the title.`)
    return {
      id: (id as string).trim(),
      ...(notes === undefined ? {} : { notes: (notes as string).trim() }),
      ...(title === undefined ? {} : { title: (title as string).trim() }),
    }
  })
  if (new Set(out.map((p) => p.id)).size !== out.length) bad("Each person may be sent once.")
  return out
}

export interface TrimOutcome {
  id: string
  status: "trimmed" | "unchanged" | "not_found" | "in_lookup" | "failed"
  /** What came out, by name. */
  removed?: PersonalDetail[]
  /** Old history entries that lost a value. */
  history_entries?: number
}

/**
 * Trim these People, and every waiting phone arrival stored before the rule. Each Person is one transaction, so a failure
 * leaves that one as they were and the rest go on. Refused (409 `busy`) while a phone sync runs: a run that read a
 * contact before the trim could write the details back.
 */
export async function trimContacts(people: ContactTrimInput[], actor: string): Promise<{ results: TrimOutcome[]; arrivals_trimmed: number }> {
  const at = new Date().toISOString()
  const one = async (input: ContactTrimInput): Promise<TrimOutcome> => {
    const { id } = input
    try {
      const plan = await trimContact(firestoreCoreStore, { ...input, actor, at })
      return plan ? { id, status: "trimmed", removed: plan.removed, history_entries: plan.activities.length } : { id, status: "unchanged" }
    } catch (err) {
      if (err instanceof CoreRuleError && (err.code === "not_found" || err.code === "in_lookup")) return { id, status: err.code }
      console.error(`[contact-trim] ${id}: ${err instanceof Error ? err.name : "error"}`)
      return { id, status: "failed" }
    }
  }
  const out = await withContactsLock(async () => {
    const results: TrimOutcome[] = []
    for (let i = 0; i < people.length; i += CONCURRENCY) results.push(...(await Promise.all(people.slice(i, i + CONCURRENCY).map(one))))
    return { results, arrivals_trimmed: await trimStoredArrivals(true) }
  })
  if (out === "busy") throw new CoreRuleError("The phone sync is running. Nothing was changed; try again in a few minutes.", 409, "busy")
  return out
}

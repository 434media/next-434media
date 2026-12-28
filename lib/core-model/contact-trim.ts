// Taking the phone's personal details out of the CRM: the founder's rule of 2026-12-28 (./address-book.ts), applied to
// records stored before it. New ones never hold them. Pure planning, and one write against the CoreStore interface, so
// it is tested without Firestore (lib/__tests__/core-model-contact-trim.test.ts). Callers: the founder's one-time trim
// (./contact-trim-server.ts) and a restore from the Lookup (./lookup-move.ts).
//
// The details are in four places, and all four go together, in one transaction per Person:
//   - the Person's address book, and the copy the sync compares with (`google.snapshot`), so the next sync finds nothing
//     changed and logs nothing;
//   - `Person.notes`, when the text is the phone's note. One typed in the CRM is left alone. Its copy in the address book
//     does not make it the phone's: a CRM edit used to be copied there, so the history says who wrote it;
//   - the history the sync and the inbox wrote: the old values in address-book changes, and the phone's company field and
//     note on the arrival itself;
//   - the edit history of `notes`, where the replaced text was the phone's.
// An entry in the history is kept, with the field's name; only the value goes. One new entry names what came out, never a
// value, and what was set in its place. Running it again changes nothing.

import type { Activity, Person } from "@/types/core-model"
import { applyPersonEditToBook, businessDetailsOnly, normalizeAddressBook, PERSONAL_DETAILS, personalDetailsIn, type PersonalDetail } from "./address-book"
import { isInLookup } from "./lookup-mark"
import { CoreRuleError, type ActivityRedaction, type CoreStore, type NewPerson, type PersonTrimPlan } from "./service"
import { effectiveVisibility } from "./visibility"

/** The note a Cleanup move left on a person whose company was made from the phone's company field: its body is that field. */
export const PHONE_COMPANY_NOTE = "Kept as a note: the phone's company field"

export interface ContactTrimInput {
  id: string
  /** The Person's notes from now on. Left out, the phone's note is removed and one typed in the CRM stays. */
  notes?: string
  /** The Person's job title from now on. */
  title?: string
}

/** What each detail is called in the history. */
const WORDS: Record<PersonalDetail, string> = {
  nicknames: "nicknames",
  addresses: "addresses",
  birthday: "birthday",
  events: "dates",
  urls: "websites",
  relations: "related people",
  custom_fields: "custom fields",
  notes: "phone note",
  photo_url: "photo",
  company: "phone company field",
  department: "department",
}

type Change = NonNullable<Activity["change"]>[number]
const isDetail = (field: string): field is PersonalDetail => (PERSONAL_DETAILS as readonly string[]).includes(field)
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "")
const notesEdits = (activities: Activity[]) => activities.filter((a) => a.type === "record_edit").flatMap((a) => (a.change ?? []).filter((c) => c.field === "notes"))

/** One logged value of `organizations`: the job titles stay, the phone's company and department go. */
function titlesOnly(value: unknown): { value: unknown; removed: PersonalDetail[] } {
  const book = normalizeAddressBook({ organizations: value })
  const removed = personalDetailsIn(book)
  if (!removed.length) return { value, removed }
  const { organizations } = businessDetailsOnly(book)
  return { value: organizations.length ? organizations : null, removed }
}

/** An Activity with the personal details taken out, or null when it holds none. */
function redact(a: Activity, isPhoneNote: (value: unknown, side: "before" | "after") => boolean): { patch: ActivityRedaction; removed: PersonalDetail[] } | null {
  const removed: PersonalDetail[] = []
  const patch: ActivityRedaction = {}
  // The arrival from the phone, as the import or the inbox stored it: the company field and the note.
  if (a.type === "google_contact") {
    if (a.contact.company) {
      patch.contact = { ...a.contact }
      delete patch.contact.company
      removed.push("company")
    }
    if (a.body) {
      patch.body = null
      removed.push("notes")
    }
  }
  if (a.type === "note" && a.summary === PHONE_COMPANY_NOTE && a.body) {
    patch.body = null
    removed.push("company")
  }
  const without = (c: Change, side: "before" | "after"): unknown => {
    const value = c[side]
    if (value === null || value === undefined || value === "") return value
    if (a.type === "record_edit") {
      if (c.field !== "notes" || !isPhoneNote(value, side)) return value
      removed.push("notes")
      return null
    }
    if (c.field === "organizations") {
      const titles = titlesOnly(value)
      removed.push(...titles.removed)
      return titles.value
    }
    if (!isDetail(c.field)) return value
    removed.push(c.field)
    return null
  }
  if (a.change && (a.type === "address_book_change" || a.type === "record_edit")) {
    const change = a.change.map((c) => ({ ...c, before: without(c, "before"), after: without(c, "after") }))
    if (change.some((c, i) => c.before !== a.change![i].before || c.after !== a.change![i].after)) patch.change = change
  }
  return removed.length ? { patch, removed } : null
}

/** The phone's notes this Person's record holds: in the address book or the sync's copy, and never typed in the CRM. */
export function phoneNotesOf(person: Person, activities: Activity[]): Set<string> {
  const typed = new Set(notesEdits(activities).map((c) => text(c.after)))
  return new Set([text(person.address_book?.notes), text(person.google?.snapshot.notes)].filter((n) => n && !typed.has(n)))
}

/** Decide what a trim changes on one Person, or null when there is nothing to do. */
export function planContactTrim(
  person: Person,
  activities: Activity[],
  input: Omit<ContactTrimInput, "id"> & { actor: string; at: string },
): PersonTrimPlan | null {
  const patch: Partial<NewPerson> = {}
  const removed = new Set<PersonalDetail>()
  const book = person.address_book
  const snapshot = person.google?.snapshot
  for (const d of [...personalDetailsIn(book), ...personalDetailsIn(snapshot)]) removed.add(d)
  if (book && personalDetailsIn(book).length) patch.address_book = businessDetailsOnly(book)
  if (person.google && personalDetailsIn(snapshot).length) patch.google = { ...person.google, snapshot: businessDetailsOnly(person.google.snapshot) }

  const set: Change[] = []
  const phoneNotes = phoneNotesOf(person, activities)
  const current = text(person.notes)
  if (input.notes !== undefined && input.notes !== person.notes) {
    patch.notes = input.notes
    // The text replaced is not kept: it may be the phone's.
    set.push({ field: "notes", before: null, after: input.notes, winner: "crm" })
  } else if (input.notes === undefined && phoneNotes.has(current)) {
    patch.notes = undefined
    removed.add("notes")
  }
  if (input.title !== undefined && input.title !== person.title) {
    patch.title = input.title
    set.push({ field: "title", before: person.title ?? null, after: input.title, winner: "crm" })
    // As any edit here: the address book follows, so the next change on the phone is merged against it.
    if (book) {
      patch.address_book = applyPersonEditToBook(patch.address_book ?? book, { title: input.title })
      patch.address_book_edited_at = input.at
    }
  }

  // A note this call takes off the Person comes out of their history too, whoever wrote it. So does replaced text no one
  // typed here, on a contact the phone made: it is an older version of the phone's note.
  const gone = new Set([...phoneNotes, ...("notes" in patch && current ? [current] : [])])
  const typed = new Set(notesEdits(activities).map((c) => text(c.after)))
  const isPhoneNote = (value: unknown, side: "before" | "after") =>
    gone.has(text(value)) || (side === "before" && person.source === "google_contacts" && !typed.has(text(value)))
  const redactions: PersonTrimPlan["activities"] = []
  for (const a of activities) {
    const r = redact(a, isPhoneNote)
    if (!r) continue
    redactions.push({ id: a.id, patch: r.patch })
    for (const d of r.removed) removed.add(d)
  }

  if (!Object.keys(patch).length && !redactions.length) return null
  const names = PERSONAL_DETAILS.filter((d) => removed.has(d))
  const summary = [
    names.length ? `Personal details from the phone removed: ${names.map((d) => WORDS[d]).join(", ")}.` : "",
    set.length ? `Edited: ${set.map((c) => c.field).join(", ")}.` : "",
  ]
  return {
    patch,
    activities: redactions,
    removed: names,
    entry: {
      type: "record_edit",
      source: "manual",
      occurred_at: input.at,
      contact: { name: person.name, ...(person.emails[0] ? { email: person.emails[0] } : {}) },
      person_id: person.id,
      summary: summary.filter(Boolean).join(" "),
      ...(set.length ? { change: set } : {}),
      visibility: effectiveVisibility(person),
      created_by: input.actor,
    },
  }
}

/**
 * Trim one Person, merged-away ones included. Refused (404 `not_found`, 409 `in_lookup`) for one that is not there, or is in
 * the Lookup and is not being restored. Returns what came out, by name, or null when there was nothing to do.
 */
export async function trimContact(
  store: CoreStore,
  input: ContactTrimInput & { actor: string; at: string; restoring?: true },
): Promise<PersonTrimPlan | null> {
  return store.trimPersonAtomically(input.id, (person, activities) => {
    if (!person) throw new CoreRuleError("Not found", 404, "not_found")
    if (isInLookup(person) && !input.restoring) throw new CoreRuleError("That person is in the Lookup; a restore trims them.", 409, "in_lookup")
    return planContactTrim(person, activities, input)
  })
}

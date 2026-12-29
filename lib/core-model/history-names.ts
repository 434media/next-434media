// Names inside stored history that a viewer may not see (TSK-176). An entry on a contact can name a company, and one on a
// company can name a contact, in its text rather than by a link, so hiding the record alone leaves its name behind. The
// name is left out when the entry is read; the stored entry is never changed. Pure; ./view-filter.ts applies it.

import type { CoreView } from "./assemble"

type Entry = CoreView["activities"][number]

const A_COMPANY = "a company"
const A_CONTACT = "a contact"

const CLEARED_BEFORE = "Domain cleared: it came from "
const CLEARED_MIDDLE = "'s email, and "
const CLEARED_AFTER = " moved to another organization"

/** The entry on a company whose website came from a contact who moved (./edit.ts writes it; `namesFor` reads it). */
export const domainClearedSummary = (who: string = A_CONTACT) => `${CLEARED_BEFORE}${who}${CLEARED_MIDDLE}${who}${CLEARED_AFTER}`

/** "Acme (works_at)" as it is, or "a company (works_at)" when Acme is not a name this viewer may see. */
function linkText(value: unknown, companies: Set<string>): unknown {
  if (typeof value !== "string") return value
  const role = value.lastIndexOf(" (")
  if (role < 0) return A_COMPANY
  return companies.has(value.slice(0, role)) ? value : `${A_COMPANY}${value.slice(role)}`
}

function clearedText(summary: string, contacts: Set<string>): string {
  const end = summary.indexOf(CLEARED_MIDDLE)
  if (end > 0 && contacts.has(summary.slice(CLEARED_BEFORE.length, end))) return summary
  const after = summary.lastIndexOf(CLEARED_AFTER)
  return domainClearedSummary() + (after < 0 ? "" : summary.slice(after + CLEARED_AFTER.length))
}

/**
 * What a history entry says to a viewer. A name is kept only when it belongs to a record they may see, now or before it
 * was renamed; any other name could be a hidden record's, so it is left out. With nothing hidden from them, every entry
 * is returned as it is.
 */
export function namesFor(view: CoreView, hiddenPeople: Set<string>, hiddenOrgs: Set<string>): <A extends Entry>(a: A) => A {
  if (!hiddenPeople.size && !hiddenOrgs.size) return (a) => a
  const contacts = new Set(view.people.filter((p) => !hiddenPeople.has(p.id)).map((p) => p.name))
  const seen = new Map(view.organizations.filter((o) => !hiddenOrgs.has(o.id)).map((o) => [o.id, o]))
  const companies = new Set([A_COMPANY, ...[...seen.values()].map((o) => o.name)])
  for (const a of view.activities) {
    if (a.type !== "record_edit" || !a.organization_id || !seen.has(a.organization_id)) continue
    for (const c of a.change ?? []) if (c.field === "name") for (const v of [c.before, c.after]) if (typeof v === "string") companies.add(v)
  }
  return (a) => {
    if (a.type !== "record_edit") return a
    if (hiddenPeople.size && a.summary?.startsWith(CLEARED_BEFORE)) return { ...a, summary: clearedText(a.summary, contacts) }
    if (!hiddenOrgs.size || !a.change?.some((c) => c.field === "link_ended" || c.field === "link_added")) return a
    return {
      ...a,
      change: a.change.map((c) =>
        c.field === "link_ended" || c.field === "link_added" ? { ...c, before: linkText(c.before, companies), after: linkText(c.after, companies) } : c,
      ),
    }
  }
}

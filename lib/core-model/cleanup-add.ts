// The add plan's rules (TSK-117; the plan's 5.4, with the founder's change of 2026-12-15: no review sheet, he clicks Add
// once). The CRM rebuild finds the people 434 does business with (the inbox, QuickBooks, statements of work); this decides
// what each of them is to the CRM. Pure: no Firestore, no clock. The founder-only add-plan route gathers the inputs and
// stores the answer as a proposed run (./cleanup-add-server.ts), which adds nobody until he clicks Add.
//
// For each address, the first that holds:
//   1. someone in the CRM holds it, stored or read from an old client, lead or form list: already there;
//   2. it is not a usable address, or it is one of 434's own: left out;
//   3. someone in the Lookup holds it: they are restored, never copied. Unless a person put them there on purpose (reason
//      `removed` or `marked`): that choice stands, and they are left out;
//   4. nobody holds it, but someone in the CRM has the same full name: a possible match, left out and counted. Never merged,
//      because a shared name is not proof. Someone this same plan adds or restores counts as in the CRM, so a plan never
//      makes two people of one name;
//   5. otherwise: new.
// `restore_ids` names stored people to restore who may have no address to match on, under the same exclusions.
//
// Companies come only by the company rule (./company-rule.ts): the domain of a business email address. A new person's company
// is linked if the CRM has it, restored if it is in the Lookup, and made otherwise. A restored person keeps their own
// fields and links, so nothing is made for them; the company on their own address comes back with them if they are linked
// to it and it is in the Lookup.

import type { Organization, Person } from "@/types/core-model"
import type { CoreView } from "./assemble"
import { countOf } from "./cleanup"
import { companyFromContact } from "./company-rule"
import { isOwnDomain, normalizeEmail, personNameKeys } from "./identity"
import { isInLookup, isPersonsChoice, normalizeArchivedMark } from "./lookup-mark"

/** One person the caller asks for. `email` is as sent; `sources` say where they were found ("inbox", "QuickBooks"). */
export interface AddRequestPerson {
  email: string
  name?: string
  sources: string[]
}

export interface AddRequest {
  people: AddRequestPerson[]
  restore_ids: string[]
}

export type LeftOutWhy =
  /** Someone in the CRM has the same full name. */
  | "possible_match"
  /** In the Lookup because a person removed them or marked them. */
  | "persons_choice"
  /** One of 434's own addresses. */
  | "own_address"
  | "invalid_address"
  /** A `restore_ids` entry that names no stored person. */
  | "not_found"
export const LEFT_OUT: LeftOutWhy[] = ["possible_match", "persons_choice", "own_address", "invalid_address", "not_found"]

/** One person an add run brings in. Unlike a move's item it must hold a new person's name and address: nothing else does. */
export type AddItem =
  | { action: "add"; email: string; name?: string; sources: string[]; /** The domain of their business address. */ company?: string }
  | { action: "restore"; id: string; /** The domain of a company that comes back with them. */ company?: string }

export interface AddCounts {
  people: { new: number; restore: number; already: number }
  left_out: Record<LeftOutWhy, number>
  companies: { new: number; restore: number; already: number; /** In the Lookup by a person's choice, so left there. */ persons_choice: number }
  /** What the CRM held when the plan was made, for the recount after Add. */
  crm_before: { people: number; organizations: number }
}

/** A request left out, named by its place in `people` or by its id, so the caller can look at it. Never stored. */
export type LeftOut = { why: LeftOutWhy; row: number } | { why: LeftOutWhy; restore_id: string }

export interface AddPlan {
  items: AddItem[]
  counts: AddCounts
  left_out: LeftOut[]
}

type WholeView = Pick<CoreView, "people" | "organizations" | "affiliations">

/** Whether a record in the Lookup may come back with an add: not when a person put it there. */
export function mayComeBack(record: Pick<Person | Organization, "archived">): boolean {
  const mark = normalizeArchivedMark(record.archived)
  return !!mark && !isPersonsChoice(mark)
}

/** Linked now, or by a link that ended only because one of the two moved to the Lookup (restoring it reopens the link). */
function linked(view: WholeView, p: Person, o: Organization): boolean {
  const ended = [...(p.archived?.before.ended_links ?? []), ...(o.archived?.before.ended_links ?? [])]
  return [...view.affiliations, ...ended].some((a) => a.person_id === p.id && a.organization_id === o.id)
}

export const isOwnAddress = (email: string) => isOwnDomain(email.slice(email.indexOf("@") + 1))

/** Who holds each address, the CRM first, and the full names the CRM has. `view` is whole: the Lookup is in it. */
export function indexPeople(people: Person[]) {
  const byEmail = new Map<string, Person>()
  const names = new Set<string>()
  for (const p of people) {
    if (p.merged_into) continue
    const out = isInLookup(p)
    for (const e of p.emails) {
      const cur = byEmail.get(e)
      if (!cur || (isInLookup(cur) && !out)) byEmail.set(e, p)
    }
    if (!out) for (const k of personNameKeys(p.name)) names.add(k)
  }
  return { byEmail, names }
}

export const hasNameIn = (names: ReadonlySet<string>, name: string | undefined) => personNameKeys(name).some((k) => names.has(k))

/**
 * The plan. `view` is the whole assembled view, the Lookup included. `claimed` are stored people who hold an address the
 * view shows on nobody (one taken off their record stays theirs), by address.
 */
export function classifyAdd(view: WholeView, request: AddRequest, claimed: ReadonlyMap<string, Person> = new Map()): AddPlan {
  const { byEmail, names } = indexPeople(view.people)
  const byId = new Map(view.people.map((p) => [p.id, p]))
  const inCrm = view.people.filter((p) => !p.merged_into && !isInLookup(p)).length
  const counts: AddCounts = {
    people: { new: 0, restore: 0, already: 0 },
    left_out: Object.fromEntries(LEFT_OUT.map((w) => [w, 0])) as Record<LeftOutWhy, number>,
    companies: { new: 0, restore: 0, already: 0, persons_choice: 0 },
    crm_before: { people: inCrm, organizations: view.organizations.filter((o) => !o.merged_into && !isInLookup(o)).length },
  }
  const left_out: LeftOut[] = []
  const leave = (out: LeftOut) => {
    counts.left_out[out.why]++
    left_out.push(out)
  }
  const restore = new Map<string, Person>()
  const seen = new Set<string>()
  /** Someone with a record, counted once however many ways they were asked for. */
  const known = (p: Person, where: { row: number } | { restore_id: string }) => {
    if (seen.has(p.id)) return
    seen.add(p.id)
    if (!isInLookup(p)) counts.people.already++
    else if (p.emails.some(isOwnAddress)) leave({ why: "own_address", ...where })
    else if (!mayComeBack(p)) leave({ why: "persons_choice", ...where })
    else restore.set(p.id, p)
  }

  for (const id of new Set(request.restore_ids)) {
    const p = byId.get(id)
    if (p && !p.merged_into) known(p, { restore_id: id })
    else leave({ why: "not_found", restore_id: id })
  }

  // The same address twice is one request: the first name given, and every source.
  const asked = new Map<string, AddRequestPerson & { row: number }>()
  request.people.forEach((p, row) => {
    const email = normalizeEmail(p.email)
    const key = email || `invalid:${p.email.trim().toLowerCase()}`
    const cur = asked.get(key)
    if (!cur) asked.set(key, { email, name: p.name?.trim() || undefined, sources: Array.from(new Set(p.sources)), row })
    else {
      cur.name ??= p.name?.trim() || undefined
      cur.sources = Array.from(new Set([...cur.sources, ...p.sources]))
    }
  })
  // Whoever holds a record first, so a name is checked against everyone this plan restores.
  const strangers: (AddRequestPerson & { row: number })[] = []
  for (const p of asked.values()) {
    const holder = p.email ? (byEmail.get(p.email) ?? claimed.get(p.email)) : undefined
    if (!p.email) leave({ why: "invalid_address", row: p.row })
    else if (holder && !isInLookup(holder)) known(holder, { row: p.row })
    else if (isOwnAddress(p.email)) leave({ why: "own_address", row: p.row })
    else if (holder) known(holder, { row: p.row })
    else strangers.push(p)
  }
  for (const p of restore.values()) for (const k of personNameKeys(p.name)) names.add(k)

  const organizations = new Map<string, Organization>()
  for (const o of view.organizations) if (o.domain && !o.merged_into) organizations.set(o.domain, o)
  const companies = new Map<string, keyof AddCounts["companies"]>()
  const items: AddItem[] = []

  for (const p of restore.values()) {
    const choice = p.relationship === "personal" ? undefined : companyFromContact({ emails: p.emails })
    const o = choice?.from === "email_domain" ? organizations.get(choice.domain) : undefined
    const company = o?.domain && isInLookup(o) && linked(view, p, o) ? o.domain : undefined
    const back = !!company && mayComeBack(o!)
    if (company) companies.set(company, back ? "restore" : "persons_choice")
    items.push({ action: "restore", id: p.id, ...(back ? { company } : {}) })
  }
  counts.people.restore = restore.size

  for (const p of strangers) {
    if (hasNameIn(names, p.name)) {
      leave({ why: "possible_match", row: p.row })
      continue
    }
    for (const k of personNameKeys(p.name)) names.add(k)
    counts.people.new++
    const choice = companyFromContact({ emails: [p.email] })
    const company = choice.from === "email_domain" ? choice.domain : undefined
    if (company) {
      const o = organizations.get(company)
      companies.set(company, !o ? "new" : !isInLookup(o) ? "already" : mayComeBack(o) ? "restore" : "persons_choice")
    }
    items.push({ action: "add", email: p.email, ...(p.name ? { name: p.name } : {}), sources: p.sources, ...(company ? { company } : {}) })
  }
  for (const what of companies.values()) counts.companies[what]++
  return { items, counts, left_out }
}

/** The one counts line the founder reads before Add: who is new, restored, already there, and left out and why. */
export function addLine(c: AddCounts): string {
  const n = (x: number) => x.toLocaleString("en-US")
  const out = c.left_out
  const total = LEFT_OUT.reduce((sum, why) => sum + out[why], 0)
  const why = [
    out.possible_match && countOf(out.possible_match, "possible match: the same full name as someone in the CRM", "possible matches: the same full name as someone in the CRM"),
    out.persons_choice && `${n(out.persons_choice)} in the Removed list by a person's choice`,
    out.own_address && countOf(out.own_address, "434 address", "434 addresses"),
    out.invalid_address && countOf(out.invalid_address, "unusable address", "unusable addresses"),
    out.not_found && `${n(out.not_found)} not found`,
  ].filter(Boolean)
  const companies = [
    `${n(c.companies.new)} new`,
    `${n(c.companies.restore)} restored from the Removed list`,
    `${n(c.companies.already)} already there`,
    c.companies.persons_choice ? `${n(c.companies.persons_choice)} left in the Removed list by a person's choice` : "",
  ].filter(Boolean)
  return [
    `People: ${n(c.people.new)} new, ${n(c.people.restore)} restored from the Removed list, ${n(c.people.already)} already in the CRM, ${n(total)} left out${why.length ? ` (${why.join("; ")})` : ""}.`,
    `Their companies: ${companies.join(", ")}.`,
  ].join(" ")
}

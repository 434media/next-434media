/**
 * The 434 connector's contact tools, the checks (TSK-116; founder, 2026-12-24, "Approve": his typed instruction to an
 * assistant counts as his click for editing, removing and restoring a business contact; his sign-in only for now).
 *
 *  - `read_contact`: one contact by id, or a search that also covers the Lookup;
 *  - `add_contact`: one business contact, never a duplicate and never a cold prospect;
 *  - `update_contact`: name, emails, phones, title and company, and nothing else;
 *  - `remove_contact`: into the Lookup, or back out of it. Nothing is ever deleted.
 *
 * The server cannot tell what he typed from what an assistant took from an email, so the limits are here and in
 * ./contacts-server.ts, not in the skill alone: his sign-in only, never a contact marked personal, never the
 * bookkeeper's contact or anyone at that company, five fields, ten removes an hour, a history entry for every change.
 * One exception (founder, 2026-12-24): `add_contact` may add the bookkeeper's contact while there is none at all, with an
 * email and a company, and from then on it is his alone to change like any other bookkeeper's.
 *
 * Offered only while the published Chief of Staff is at least CONTACT_TOOLS_FLOOR (./work.ts).
 *
 * Pure.
 */
import type { ClientRecord, Lead, Task } from "../../types/crm-types"
import type { Affiliation, Organization, Person } from "../../types/core-model"
import type { AssistantId } from "../next-owner"
import type { CoreView } from "../core-model/assemble"
import type { LinkEdit, PersonEdit } from "../core-model/edit"
import { FREE_MAIL_DOMAINS, domainFromEmail, normalizeDomain, normalizeEmail, organizationNameKey, personNameKeys, phoneKey } from "../core-model/identity"
import { normalizeArchivedMark } from "../core-model/lookup-mark"
import { agentMayUse, companyIsPrivate, effectiveVisibility, type AgentPurpose, type VisibilityViewer } from "../core-model/visibility"
import { revisionOf } from "../ask/policy"
import { isOpenTask } from "../task-rule"
import { WorkRefused, assistantOf, sha256, skillVersionOf, text } from "./work"

export const NOTHING = "Nothing was written."
/** The most contacts, or deals, one search returns. `matched` says how many there are. */
export const SEARCH_LIMIT = 20
const LIST_MAX = 10

// ── Inputs ───────────────────────────────────────────────────────────────────────────────────────────────────────

const READ_FIELDS = ["id", "query", "skill_version", "assistant"]
const ADD_FIELDS = ["name", "email", "phone", "title", "company", "company_website", "different_person", "skill_version", "assistant"]
const UPDATE_FIELDS = ["id", "revision", "name", "emails", "phones", "title", "company", "company_website", "skill_version", "assistant"]
const REMOVE_FIELDS = ["id", "action", "skill_version", "assistant"]

export const CONTACT_ACTIONS = ["remove", "restore"] as const
export type ContactAction = (typeof CONTACT_ACTIONS)[number]

/**
 * Any field outside the tool's list is refused by name: consent, stage, source, country and location among them. Shared
 * with the deal tools (./deals.ts), as are the helpers below; `sets` names what the tool does set.
 */
export function onlyFields(input: object, allowed: readonly string[], sets = "a contact's name, emails, phones, title and company"): void {
  const extra = Object.keys(input).filter((k) => !allowed.includes(k))
  if (extra.length) throw new WorkRefused(`Not accepted here: ${extra.join(", ")}. An assistant sets only ${sets}. ${NOTHING}`, "field-not-allowed")
}

export interface Common {
  skillVersion: string
  assistant: AssistantId
}
export function common(input: { skill_version?: unknown; assistant?: unknown }): Common {
  return { skillVersion: skillVersionOf(input.skill_version), assistant: assistantOf(input.assistant, true) as AssistantId }
}

export const given = (v: unknown) => v !== undefined && v !== null
export const bad = (message: string) => new WorkRefused(`${message} ${NOTHING}`, "bad-input")

function email(v: unknown): string {
  const e = normalizeEmail(v)
  if (!e) throw bad("That is not an email address.")
  return e
}
function phone(v: unknown): string {
  const p = text(v, "phone", 50, { oneLine: true })
  if (p.replace(/\D/g, "").length < 7) throw bad("That is not a phone number.")
  return p
}
function list(v: unknown, field: string, one: (x: unknown) => string): string[] {
  if (!Array.isArray(v)) throw bad(`${field} is a list.`)
  if (v.length > LIST_MAX) throw bad(`${field} holds at most ${LIST_MAX}.`)
  return [...new Set(v.map(one))]
}
function website(v: unknown): string {
  const d = normalizeDomain(v)
  if (!d || FREE_MAIL_DOMAINS.has(d)) throw bad("company_website is the company's own site, e.g. example.com.")
  return d
}
export const recordId = (v: unknown) => text(v, "id", 300, { oneLine: true })

/** A title that names a bookkeeper: Bookkeeper, Book-keeper, Senior bookkeeper, Bookkeeping manager. */
export function isBookkeeperTitle(title: unknown): boolean {
  return typeof title === "string" && title.normalize("NFKD").toLowerCase().replace(/[^a-z]/g, "").includes("bookkeep")
}
const titleText = (v: unknown) => text(v, "title", 200, { oneLine: true })
/** A title an assistant may change a contact to. "" clears it. Never one that names a bookkeeper. */
function newTitle(v: unknown): string {
  if (v === "") return ""
  const t = titleText(v)
  if (isBookkeeperTitle(t)) throw new WorkRefused(`An assistant never changes a contact to that title; the founder sets it in the admin. ${NOTHING}`, "bookkeeper")
  return t
}

export type ReadContactInput = { id?: unknown; query?: unknown; skill_version?: unknown; assistant?: unknown }
export function checkReadContact(input: ReadContactInput): Common & ({ id: string } | { query: string }) {
  onlyFields(input, READ_FIELDS)
  const c = common(input)
  if (given(input.id) === given(input.query)) throw new WorkRefused("Give an id or a query, one of them.", "bad-input")
  return given(input.id) ? { ...c, id: recordId(input.id) } : { ...c, query: text(input.query, "query", 200, { min: 2, oneLine: true }) }
}

export type AddContactInput = {
  name?: unknown; email?: unknown; phone?: unknown; title?: unknown; company?: unknown; company_website?: unknown; different_person?: unknown
  skill_version?: unknown; assistant?: unknown
}
export interface CheckedAdd extends Common {
  name: string
  email?: string
  phone?: string
  title?: string
  company?: string
  website?: string
  differentPerson: boolean
}
export function checkAddContact(input: AddContactInput): CheckedAdd {
  onlyFields(input, ADD_FIELDS)
  const c = common(input)
  if (given(input.different_person) && typeof input.different_person !== "boolean") throw bad("different_person is true or false.")
  const out: CheckedAdd = {
    ...c,
    name: text(input.name, "name", 200, { min: 2, oneLine: true }),
    ...(given(input.email) ? { email: email(input.email) } : {}),
    ...(given(input.phone) ? { phone: phone(input.phone) } : {}),
    ...(given(input.title) && input.title !== "" ? { title: titleText(input.title) } : {}),
    ...companyInput(input),
    differentPerson: input.different_person === true,
  }
  // Whether one may be added at all is decided on the records (./contacts-server.ts). The email and the company are what
  // the guard then protects the rest of that company by.
  if (isBookkeeperTitle(out.title) && (!out.email || !out.company)) throw bad("The bookkeeper's contact needs an email and a company.")
  return out
}

function companyInput(input: { company?: unknown; company_website?: unknown }): { company?: string; website?: string } {
  if (!given(input.company)) {
    if (given(input.company_website)) throw bad("Give company with company_website.")
    return {}
  }
  const company = input.company === "" ? "" : text(input.company, "company", 200, { oneLine: true })
  if (!company && given(input.company_website)) throw bad("Give company with company_website.")
  return { company, ...(given(input.company_website) ? { website: website(input.company_website) } : {}) }
}

export type UpdateContactInput = {
  id?: unknown; revision?: unknown; name?: unknown; emails?: unknown; phones?: unknown; title?: unknown; company?: unknown; company_website?: unknown
  skill_version?: unknown; assistant?: unknown
}
export interface CheckedUpdate extends Common {
  id: string
  revision: string
  name?: string
  emails?: string[]
  phones?: string[]
  title?: string
  company?: string
  website?: string
}
export function checkUpdateContact(input: UpdateContactInput): CheckedUpdate {
  onlyFields(input, UPDATE_FIELDS)
  const c = common(input)
  const out: CheckedUpdate = {
    ...c,
    id: recordId(input.id),
    revision: text(input.revision, "revision", 64, { oneLine: true }),
    ...(given(input.name) ? { name: text(input.name, "name", 200, { min: 2, oneLine: true }) } : {}),
    ...(given(input.emails) ? { emails: list(input.emails, "emails", email) } : {}),
    ...(given(input.phones) ? { phones: list(input.phones, "phones", phone) } : {}),
    ...(given(input.title) ? { title: newTitle(input.title) } : {}),
    ...companyInput(input),
  }
  if (!["name", "emails", "phones", "title", "company"].some((k) => k in out)) throw bad("Give at least one of name, emails, phones, title or company.")
  return out
}

export type RemoveContactInput = { id?: unknown; action?: unknown; skill_version?: unknown; assistant?: unknown }
export function checkRemoveContact(input: RemoveContactInput): Common & { id: string; action: ContactAction } {
  onlyFields(input, REMOVE_FIELDS)
  const c = common(input)
  if (!(CONTACT_ACTIONS as readonly unknown[]).includes(input.action)) throw bad("action is remove or restore. A contact is never deleted.")
  return { ...c, id: recordId(input.id), action: input.action as ContactAction }
}

// ── Who may be touched ───────────────────────────────────────────────────────────────────────────────────────────

/** The CRM and the Lookup, each as the founder may see it (lib/core-model/view-filter.ts). */
export interface ContactViews {
  crm: CoreView
  lookup: CoreView
}

/**
 * Whether an assistant may use a contact at all. The founder may see his personal contacts; an assistant may not, so a
 * personal or private one is "not found" for all four tools, and nothing says it is there.
 */
export function mayUse(person: Person, purpose: AgentPurpose, viewer: VisibilityViewer): boolean {
  return agentMayUse(person, purpose, viewer) && effectiveVisibility(person) !== "private"
}

export interface FoundContact {
  person: Person
  inLookup: boolean
}

/** The contact with this id, or the stored copy that replaced it when it was read from an old list. */
export function findContact(v: ContactViews, id: string): FoundContact | null {
  const pick = (people: Person[]) => people.find((p) => p.id === id) ?? people.find((p) => p.supersedes?.includes(id))
  const inCrm = pick(v.crm.people)
  if (inCrm) return { person: inCrm, inLookup: false }
  const inLookup = pick(v.lookup.people)
  return inLookup ? { person: inLookup, inLookup: true } : null
}

export const notFound = () => new WorkRefused(`No business contact has that id. Search with read_contact. ${NOTHING}`, "not-found")

/** The id as the log and the ledger may hold it: an id's characters only, never an address. */
export function loggableId(id: string): string | undefined {
  return id.length <= 180 && /^[A-Za-z0-9][A-Za-z0-9_.:~-]*$/.test(id) ? id : undefined
}

const linksIn = (v: ContactViews): Affiliation[] => [...v.crm.affiliations, ...v.lookup.affiliations]
const organizationsIn = (v: ContactViews): Map<string, Organization> => new Map([...v.lookup.organizations, ...v.crm.organizations].map((o) => [o.id, o]))

/** A contact's current links as the list they are in shows them, which is what an edit replaces. */
const linksOf = (v: ContactViews, { person, inLookup }: FoundContact): Affiliation[] =>
  (inLookup ? v.lookup : v.crm).affiliations.filter((a) => a.person_id === person.id)

/** What the founder alone changes: the bookkeeper's contact, everyone at that company, and the company itself. */
export interface Protected {
  people: Set<string>
  organizations: Set<string>
  domains: Set<string>
  names: Set<string>
}

/**
 * Found from the records themselves, by title (on the contact or on their link), in the CRM and the Lookup, personal
 * ones included: whoever holds the title is protected, so no name or address is written in this public code.
 */
export function protectedContacts(v: ContactViews): Protected {
  const links = linksIn(v), organizations = organizationsIn(v)
  const titled = new Set([
    ...[...v.crm.people, ...v.lookup.people].filter((p) => isBookkeeperTitle(p.title)).map((p) => p.id),
    ...links.filter((a) => isBookkeeperTitle(a.title)).map((a) => a.person_id),
  ])
  const theirs = links.filter((a) => titled.has(a.person_id)).map((a) => a.organization_id)
  const emails = [...v.crm.people, ...v.lookup.people].filter((p) => titled.has(p.id)).flatMap((p) => p.emails)
  const known = theirs.flatMap((id) => organizations.get(id) ?? [])
  const names = new Set(known.map((o) => organizationNameKey(o.name)).filter(Boolean))
  return {
    people: titled,
    // A second record of the same company counts as theirs: an add links by web address, beside one held by name alone.
    organizations: new Set([...theirs, ...[...organizations.values()].filter((o) => names.has(organizationNameKey(o.name))).map((o) => o.id)]),
    domains: new Set([...known.map((o) => o.domain ?? ""), ...emails.map(domainFromEmail)].filter(Boolean)),
    names,
  }
}

export function isProtected(v: ContactViews, p: Protected, person: Person): boolean {
  return (
    p.people.has(person.id) ||
    linksIn(v).some((a) => a.person_id === person.id && p.organizations.has(a.organization_id)) ||
    person.emails.some((e) => p.domains.has(domainFromEmail(e)))
  )
}

/** Whether these details would put a contact at the protected company: by its name, its site or an address there. */
export function reachesProtected(p: Protected, to: { company?: string; website?: string; emails?: string[] }): boolean {
  return (
    (!!to.company && p.names.has(organizationNameKey(to.company))) ||
    (!!to.website && p.domains.has(to.website)) ||
    (to.emails ?? []).some((e) => p.domains.has(domainFromEmail(e)))
  )
}

export const bookkeeperRefusal = (id?: string) =>
  new WorkRefused(`That is the bookkeeper's contact, or their company's. Only the founder changes it, in the admin. ${NOTHING}`, "bookkeeper", id && loggableId(id))

/** Every stored contact and link, with nothing filtered out: personal contacts and the Lookup included. */
export interface StoredContacts {
  people: Person[]
  affiliations: Affiliation[]
}

/** Whether a stored contact holds the bookkeeper's title, on the contact or on a link. An ended link is a job they left. */
export function bookkeeperStored({ people, affiliations }: StoredContacts): boolean {
  return people.some((p) => !p.merged_into && isBookkeeperTitle(p.title)) || affiliations.some((a) => a.active !== false && isBookkeeperTitle(a.title))
}

/** The same words whoever holds the title, so nothing says it is a personal contact, or who. */
export const bookkeeperHeld = () =>
  new WorkRefused(`An assistant adds the bookkeeper's contact only while the CRM and the Removed list hold none, and there is one. The founder adds or changes it in the admin. ${NOTHING}`, "bookkeeper")

// ── What a caller reads ──────────────────────────────────────────────────────────────────────────────────────────

export interface ContactRecord {
  id: string
  name: string
  emails: string[]
  phones: string[]
  title: string | null
  /** Their company, or the first of several (then `other_companies` holds the rest). */
  company: string | null
  other_companies?: string[]
  in_lookup: boolean
  /** Changes with any change to the contact or their company links. update_contact needs the one last read. */
  revision: string
}

/**
 * A hash of what was read, with the record's own `updated_at`: a change to a company link does not touch the person's
 * `updated_at`, and a contact joined with an old list's row changes when that row does.
 */
export function contactRevision(v: ContactViews, { person, inLookup }: FoundContact): string {
  const links = linksOf(v, { person, inLookup }).map((a) => [a.organization_id, a.role, a.title ?? ""].join("|")).sort()
  return sha256(JSON.stringify([person.id, revisionOf(person.updated_at), person.name, person.emails, person.phones, person.title ?? "", links, inLookup])).slice(0, 16)
}

/** The names of their companies, leaving out one that shows only to the founder: an assistant is not told of it (TSK-176). */
const companiesOf = (v: ContactViews, found: FoundContact): string[] => {
  const organizations = organizationsIn(v)
  return [...new Set(linksOf(v, found).flatMap((a) => {
    const company = organizations.get(a.organization_id)
    return company && !companyIsPrivate(company) ? company.name : []
  }))]
}

export function contactRecord(v: ContactViews, found: FoundContact): ContactRecord {
  const { person, inLookup } = found
  const [company, ...others] = companiesOf(v, found)
  return {
    id: person.id,
    name: person.name,
    emails: person.emails,
    phones: person.phones,
    title: person.title ?? null,
    company: company ?? null,
    ...(others.length ? { other_companies: others } : {}),
    in_lookup: inLookup,
    revision: contactRevision(v, found),
  }
}

/** One row of a search: enough to tell people apart. The rest, and the revision, come from reading one by id. */
export type ContactRow = Pick<ContactRecord, "id" | "name" | "title" | "company" | "in_lookup"> & { email: string | null }

/** Text as a search compares it: no accents, no capitals. */
export const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()

/**
 * Business contacts in the CRM and the Lookup matching every word, or a phone: a whole number however it is written
 * (with or without the country code), or a run of four or more of its digits.
 */
export function searchContacts(v: ContactViews, query: string, viewer: VisibilityViewer): { matched: number; contacts: ContactRow[] } {
  const words = plain(query).split(/\s+/).filter(Boolean)
  const digits = /[a-z@]/i.test(query) ? "" : query.replace(/\D/g, "")
  const number = digits && phoneKey(query)
  const dialled = (x: string) => (number ? phoneKey(x) === number : digits.length >= 4 && x.replace(/\D/g, "").includes(digits))
  const rows = ([[v.crm.people, false], [v.lookup.people, true]] as const).flatMap(([people, inLookup]) =>
    people.filter((p) => mayUse(p, "read", viewer)).flatMap((p): ContactRow[] => {
      const companies = companiesOf(v, { person: p, inLookup })
      const hay = plain([p.name, ...p.emails, p.title ?? "", ...companies].join(" "))
      const hit = words.every((w) => hay.includes(w)) || p.phones.some(dialled)
      return hit ? [{ id: p.id, name: p.name, title: p.title ?? null, company: companies[0] ?? null, email: p.emails[0] ?? null, in_lookup: inLookup }] : []
    }),
  )
  return { matched: rows.length, contacts: rows.slice(0, SEARCH_LIMIT) }
}

// ── What stays open ──────────────────────────────────────────────────────────────────────────────────────────────

export interface OpenItems {
  tasks: number
  deals: number
  open_lead: boolean
  live_outreach: boolean
}

/**
 * What a remove does not close: open tasks that name the contact as next owner, or sit on one of their deals or on a
 * client row they were read from; open deals that hold their address or belong to such a row; an open lead; and an active
 * outreach sequence.
 */
export function openItemsOf(person: Person, from: { tasks: Task[]; clients: ClientRecord[]; leads: Lead[] }): OpenItems {
  const ids = new Set([person.id, ...(person.supersedes ?? [])])
  const emails = new Set(person.emails)
  const rows = (collection: string) => new Set(person.legacy_refs.filter((r) => r.collection === collection).map((r) => r.id))
  const clientRows = rows("crm_clients"), leadRows = rows("leads")
  const holds = (e: unknown) => emails.has(normalizeEmail(e))
  const deals = from.clients.filter(
    (c) =>
      c.is_opportunity && !c.is_archived && c.disposition !== "closed_won" && c.disposition !== "closed_lost" &&
      (clientRows.has(c.id) || (!!c.client_id && clientRows.has(c.client_id)) || holds(c.email) || (c.contacts ?? []).some((x) => holds(x.email))),
  )
  const dealIds = new Set(deals.map((d) => d.id))
  const leads = from.leads.filter((l) => leadRows.has(l.id) || holds(l.email))
  return {
    tasks: from.tasks.filter((t) => isOpenTask(t.status) && (ids.has(t.next_owner?.person_id ?? "") || dealIds.has(t.opportunity_id ?? "") || clientRows.has(t.client_id ?? ""))).length,
    deals: deals.length,
    open_lead: leads.some((l) => l.status !== "converted" && l.status !== "archived"),
    live_outreach: leads.some((l) => l.outreach_sequence?.status === "active"),
  }
}

/** What a remove tells the person: nothing is deleted, what is still open, and that an opt-out is another thing. */
export function removedNote(open: OpenItems | null): string {
  const n = (count: number, one: string) => (count ? [`${count} open ${one}${count === 1 ? "" : "s"}`] : [])
  const items = open ? [...n(open.tasks, "task"), ...n(open.deals, "deal"), ...(open.open_lead ? ["an open lead"] : [])] : []
  return [
    "They are in the Removed list, out of the CRM's lists. Nothing was deleted; restore them at any time.",
    !open ? "What is still open for them could not be read: check their tasks, deals and lead." : items.length ? `Still open, and not closed by this: ${items.join(", ")}.` : "No open task, deal or lead was found for them.",
    ...(open?.live_outreach ? ["Their outreach sequence stops at its next step, and a restore does not restart it."] : []),
    "This is not an opt-out: whether they get newsletters has not changed.",
  ].join(" ")
}

// ── Duplicates and companies ─────────────────────────────────────────────────────────────────────────────────────

export interface Duplicates {
  /** The contact holding this email. `usable` false: a personal one, which is never named. */
  email?: { found: FoundContact; usable: boolean }
  /** Business contacts with the same name or phone. Personal ones are left out, unnamed. */
  alike: FoundContact[]
}

export function duplicatesOf(v: ContactViews, add: { name: string; email?: string; phone?: string }, viewer: VisibilityViewer): Duplicates {
  const everyone = [...v.crm.people.map((person) => ({ person, inLookup: false })), ...v.lookup.people.map((person) => ({ person, inLookup: true }))]
  const byEmail = add.email ? everyone.find(({ person }) => person.emails.includes(add.email as string)) : undefined
  const names = new Set(personNameKeys(add.name)), number = phoneKey(add.phone)
  return {
    ...(byEmail ? { email: { found: byEmail, usable: mayUse(byEmail.person, "read", viewer) } } : {}),
    alike: everyone.filter(
      ({ person }) => mayUse(person, "read", viewer) && (personNameKeys(person.name).some((k) => names.has(k)) || (!!number && person.phones.some((p) => phoneKey(p) === number))),
    ),
  }
}

/**
 * Names the contact an email already belongs to. One in the Lookup comes with the offer to restore it. For a bookkeeper's
 * add, `bookkeeper` says who gives that contact the title: update_contact never does.
 */
export function duplicateRefusal(d: FoundContact | null, bookkeeper = false): WorkRefused {
  if (!d) return new WorkRefused(`That email is already on file and cannot be used here. The founder can look it up on the admin's People page. ${NOTHING}`, "duplicate")
  const { person, inLookup } = d
  return inLookup
    ? new WorkRefused(`That email belongs to ${person.name} (id ${person.id}), who was removed and is in the Removed list. Offer to restore them with remove_contact, action restore.${bookkeeper ? " Only the founder then gives them that title, in the admin." : ""} ${NOTHING}`, "in-lookup", loggableId(person.id))
    : new WorkRefused(`That email already belongs to ${person.name} (id ${person.id}). ${bookkeeper ? "Only the founder gives them that title, in the admin." : "Change that contact with update_contact instead."} ${NOTHING}`, "duplicate", loggableId(person.id))
}

export function alikeRefusal(alike: FoundContact[]): WorkRefused {
  const who = alike.slice(0, 5).map(({ person, inLookup }) => `${person.name} (id ${person.id}${inLookup ? ", in the Removed list" : ""})`).join("; ")
  return new WorkRefused(`There may already be a contact for this person, by name or phone: ${who}. Ask the founder. If it is someone else, call again with different_person true. ${NOTHING}`, "possible-duplicate")
}

/**
 * The company a name and site mean: one the CRM has (by site, else by name), or a new one. With a site, a name matches
 * only a company that has no site on file: one with another site is another company. Refused when it is in the Lookup, and
 * when the name fits more than one.
 */
export function companyTarget(v: ContactViews, company: string, site?: string): Pick<LinkEdit, "organization_id" | "create"> {
  if (site) {
    const held = v.crm.organizations.find((o) => o.domain === site)
    if (held) return { organization_id: held.id }
    if (v.lookup.organizations.some((o) => o.domain === site)) throw companyInLookup()
    const siteless = companiesNamed(v, company).filter((o) => !o.domain)
    if (siteless.length > 1) throw new WorkRefused(`More than one company has that name and no website on file. The founder links the right one in the admin. ${NOTHING}`, "ambiguous-company")
    return siteless.length ? { organization_id: siteless[0].id } : { create: { name: company, domain: site } }
  }
  const key = organizationNameKey(company)
  const named = companiesNamed(v, company)
  if (named.length > 1) throw new WorkRefused(`More than one company has that name. Give company_website. ${NOTHING}`, "ambiguous-company")
  if (named.length) return { organization_id: named[0].id }
  if (key && v.lookup.organizations.some((o) => organizationNameKey(o.name) === key)) throw companyInLookup()
  return { create: { name: company } }
}
/** The CRM's companies with this name, as the CRM compares names. */
export function companiesNamed(v: ContactViews, company: string): Organization[] {
  const key = organizationNameKey(company)
  return key ? v.crm.organizations.filter((o) => organizationNameKey(o.name) === key) : []
}
export const companyInLookup = () => new WorkRefused(`That company is in the Removed list. The founder restores it in the admin's Removed tab first. ${NOTHING}`, "company-in-lookup")

/**
 * The edit to make, with only what differs from the contact as it stands, and the names of the fields it changes. A new
 * company replaces the one they have; with several, which one to end is the founder's choice, in the admin. A link to a
 * company that shows only to him is neither counted nor ended: the assistant was never told of it.
 */
export function contactEdit(v: ContactViews, person: Person, c: CheckedUpdate): { edit: PersonEdit; fields: string[] } {
  const edit: PersonEdit = {}
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  if (c.name !== undefined && c.name !== person.name) edit.name = c.name
  if (c.emails && !same(c.emails, person.emails)) edit.emails = c.emails
  if (c.phones && !same(c.phones, person.phones)) edit.phones = c.phones
  // A key present with no value clears the title.
  if (c.title !== undefined && c.title !== (person.title ?? "")) edit.title = c.title || undefined
  if (c.company !== undefined) {
    const links = linksOf(v, { person, inLookup: false })
    const organizations = organizationsIn(v)
    const untold = links.filter((a) => organizations.has(a.organization_id) && companyIsPrivate(organizations.get(a.organization_id)))
    const told = links.filter((a) => !untold.includes(a))
    const target = c.company ? companyTarget(v, c.company, c.website) : null
    const already = target ? links.some((a) => a.organization_id === target.organization_id) : told.length === 0
    if (!already) {
      // Two links to one company (two roles there) are one company.
      if (new Set(told.map((a) => a.organization_id)).size > 1) throw new WorkRefused(`They are linked to more than one company, so which one to end is the founder's choice, in the admin. ${NOTHING}`, "several-companies", loggableId(person.id))
      edit.links = [
        ...(target ? [{ ...target, role: "works_at" as const, ...(c.title ? { title: c.title } : {}) }] : []),
        ...untold.map((a) => ({ organization_id: a.organization_id, role: a.role, ...(a.title ? { title: a.title } : {}) })),
      ]
    }
  }
  return { edit, fields: Object.keys(edit).map((k) => (k === "links" ? "company" : k)) }
}

/** When a contact was put in the Lookup and why, for a reader. */
export function lookupNote(person: Person): { at: string; reason: string } | undefined {
  const mark = normalizeArchivedMark(person.archived)
  return mark && { at: mark.at, reason: mark.reason }
}

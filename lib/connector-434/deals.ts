/**
 * The 434 connector's deal tools, the checks (TSK-180; founder, 2026-12-27: "Poli should be able to create deals, he is
 * my assistant and in the future, when we bring on sales people, or a person who is creating deal flow, they will need to
 * be able to do the same thing through the connector").
 *
 *  - `read_deal`: one deal by id, or a search;
 *  - `create_deal`: one deal, never a second one for the same work, never one already closed;
 *  - `update_deal`: the nine fields, on the deal as it was last read. Nothing here deletes or archives.
 *
 * A deal is a `crm_clients` record with `is_opportunity`, as the admin's Opportunity form saves it. The person who signed
 * in owns what their assistant creates. Whose a deal is, and so who finds it, is lib/deal-owners.ts and
 * lib/deal-amounts.ts, and nothing here decides it again.
 *
 * The server cannot tell what the person typed from what an assistant took from an email, so the limits are here and in
 * ./deals-server.ts, not in the skill alone: who may use the tools, nine fields, the cold sources locked, a history entry
 * for every change.
 *
 * Offered only while the published Chief of Staff is at least DEAL_TOOLS_FLOOR (./work.ts).
 *
 * Pure.
 */
import { BRANDS, DISPOSITION_OPTIONS, type DOC, type Disposition } from "../../components/crm/types"
import type { ClientRecord } from "../../types/crm-types"
import { organizationNameKey } from "../core-model/identity"
import type { Change } from "../ask/edits"
import type { NewClient } from "../firestore-crm"
import { COLD_LEAD_SOURCES, coldGateEditRefusal } from "../prospecting/scorer"
import { NOTHING, SEARCH_LIMIT, bad, common, given, loggableId, onlyFields, plain, recordId, type Common } from "./contacts"
import { WEB_LINKS_MAX, WorkRefused, checkWebLinks, dayOf, sha256, text } from "./work"

// ── Inputs ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** What the tools set, by the name a caller uses. Each is stored in the field the admin's form saves it to (dealUpdates). */
export const DEAL_FIELDS = ["client", "title", "brand", "stage", "value", "source", "next_step", "next_step_date", "web_links"] as const
const READ_FIELDS = ["id", "query", "skill_version", "assistant"]
const CREATE_FIELDS = [...DEAL_FIELDS, "different_work", "skill_version", "assistant"]
const UPDATE_FIELDS = ["id", "revision", ...DEAL_FIELDS, "skill_version", "assistant"]
const SETS = "a deal's client, title, brand, stage, value, source, next step, its date and links"

/** The stored stages (`disposition`). A new deal starts at one of the open ones. */
export const DEAL_STAGES: readonly Disposition[] = DISPOSITION_OPTIONS.map((o) => o.value)
const CLOSED: readonly Disposition[] = ["closed_won", "closed_lost"]
export const OPEN_DEAL_STAGES: readonly Disposition[] = DEAL_STAGES.filter((s) => !CLOSED.includes(s))
/** How a deal came to us: the values the admin's form offers (components/crm/OpportunityDetailDrawer.tsx). None is cold. */
export const DEAL_SOURCES = ["existing", "web", "cold_call", "event", "inbound_call", "referral", "warm_intro"] as const

type FieldInput = Partial<Record<(typeof DEAL_FIELDS)[number], unknown>>
export interface CheckedFields {
  client?: string
  title?: string
  brand?: string
  stage?: Disposition
  value?: number
  source?: string
  /** "" clears it. */
  nextStep?: string
  /** "" clears it. */
  nextStepDate?: string
  /** The full list, as given. New ones are checked against the links the deal holds already (dealLinks). */
  webLinks?: string[]
}

/** A move to or from a cold source is refused by the one rule (lib/prospecting/scorer.ts), whichever way it goes. */
function coldRefusal(current: string | undefined, source: string): void {
  const refused = coldGateEditRefusal({ source: current }, { source })
  if (refused) throw new WorkRefused(`${refused} ${NOTHING}`, "cold-source")
}

function sourceOf(v: unknown): string {
  if (typeof v === "string" && COLD_LEAD_SOURCES.has(v)) coldRefusal(undefined, v)
  if (!(DEAL_SOURCES as readonly unknown[]).includes(v)) throw bad(`source is one of ${DEAL_SOURCES.join(", ")}.`)
  return v as string
}

function checkFields(i: FieldInput, now: string): CheckedFields {
  if (given(i.brand) && !(BRANDS as readonly unknown[]).includes(i.brand)) throw bad(`brand is one of ${BRANDS.join(", ")}.`)
  if (given(i.stage) && !(DEAL_STAGES as readonly unknown[]).includes(i.stage)) throw bad(`stage is one of ${DEAL_STAGES.join(", ")}.`)
  if (given(i.value) && !(typeof i.value === "number" && Number.isFinite(i.value) && i.value >= 0)) throw bad("value is a number of dollars, 0 or more.")
  if (given(i.web_links) && !(Array.isArray(i.web_links) && i.web_links.length <= WEB_LINKS_MAX && i.web_links.every((l) => typeof l === "string"))) {
    throw bad(`web_links is the full list of the deal's links, at most ${WEB_LINKS_MAX}.`)
  }
  return {
    ...(given(i.client) ? { client: text(i.client, "client", 200, { min: 2, oneLine: true }) } : {}),
    ...(given(i.title) ? { title: text(i.title, "title", 200, { min: 3, oneLine: true }) } : {}),
    ...(given(i.brand) ? { brand: i.brand as string } : {}),
    ...(given(i.stage) ? { stage: i.stage as Disposition } : {}),
    ...(given(i.value) ? { value: i.value as number } : {}),
    ...(given(i.source) ? { source: sourceOf(i.source) } : {}),
    ...(given(i.next_step) ? { nextStep: i.next_step === "" ? "" : text(i.next_step, "next_step", 500, { oneLine: true }) } : {}),
    ...(given(i.next_step_date) ? { nextStepDate: i.next_step_date === "" ? "" : dayOf(i.next_step_date, "next_step_date", now) } : {}),
    ...(given(i.web_links) ? { webLinks: (i.web_links as string[]).map((l) => l.trim()).filter(Boolean) } : {}),
  }
}

interface CommonInput { skill_version?: unknown; assistant?: unknown }

export type ReadDealInput = CommonInput & { id?: unknown; query?: unknown }
export function checkReadDeal(input: ReadDealInput): Common & ({ id: string } | { query: string }) {
  onlyFields(input, READ_FIELDS, SETS)
  const c = common(input)
  if (given(input.id) === given(input.query)) throw new WorkRefused("Give an id or a query, one of them.", "bad-input")
  return given(input.id) ? { ...c, id: recordId(input.id) } : { ...c, query: text(input.query, "query", 200, { min: 2, oneLine: true }) }
}

export type CreateDealInput = CommonInput & FieldInput & { different_work?: unknown }
export type CheckedCreateDeal = Common & CheckedFields & { client: string; title: string; brand: string; stage: Disposition; differentWork: boolean }
export function checkCreateDeal(input: CreateDealInput, now: string): CheckedCreateDeal {
  onlyFields(input, CREATE_FIELDS, SETS)
  const c = common(input)
  if (given(input.different_work) && typeof input.different_work !== "boolean") throw bad("different_work is true or false.")
  const f = checkFields(input, now)
  if (!f.client || !f.title || !f.brand) throw bad("A new deal needs a client, a title (the work) and a brand.")
  const stage = f.stage ?? "discovery"
  if (!OPEN_DEAL_STAGES.includes(stage)) throw new WorkRefused(`A new deal starts at ${OPEN_DEAL_STAGES.join(" or ")}. Create it, then move it with update_deal. ${NOTHING}`, "closed-stage")
  return { ...c, ...f, client: f.client, title: f.title, brand: f.brand, stage, differentWork: input.different_work === true }
}

export type UpdateDealInput = CommonInput & FieldInput & { id?: unknown; revision?: unknown }
export type CheckedUpdateDeal = Common & CheckedFields & { id: string; revision: string }
export function checkUpdateDeal(input: UpdateDealInput, now: string): CheckedUpdateDeal {
  onlyFields(input, UPDATE_FIELDS, SETS)
  const c = common(input)
  const f = checkFields(input, now)
  if (!Object.keys(f).length) throw bad(`Give at least one of ${DEAL_FIELDS.join(", ")}.`)
  return { ...c, ...f, id: recordId(input.id), revision: text(input.revision, "revision", 64, { oneLine: true }) }
}

// ── The next step ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A deal has a follow-up date and notes, and no field for the step itself. So the step is the notes' first line, "Next
 * step: ...", where the admin's drawer shows it and a person can edit it. Only that line is ever replaced.
 */
const NEXT_STEP = /^next step:[ \t]*(.*?)[ \t]*(?:\r?\n|$)/i

export const nextStepOf = (notes: string | undefined): string | null => NEXT_STEP.exec(notes ?? "")?.[1] || null

export function withNextStep(notes: string | undefined, step: string): string {
  const rest = (notes ?? "").replace(NEXT_STEP, "")
  return [step ? `Next step: ${step}` : "", rest].filter(Boolean).join("\n")
}

// ── What a caller reads ──────────────────────────────────────────────────────────────────────────────────────────

export interface DealRecord {
  id: string
  /** Its short reference, OPP-1045. */
  ref: string | null
  client: string
  /** The client account the deal is linked to, when it is. */
  client_id: string | null
  title: string | null
  brand: string | null
  stage: Disposition
  value: number
  source: string | null
  next_step: string | null
  next_step_date: string | null
  web_links: string[]
  assigned_to: string | null
  archived: boolean
  /** Changes with any change to the deal. update_deal needs the one last read. */
  revision: string
}

const clientOf = (d: ClientRecord) => (d.company_name || d.name || "").trim()
/** A deal with no stage stored is at the first one, as the admin's board shows it. */
const stageOf = (d: ClientRecord): Disposition => d.disposition ?? "discovery"

/**
 * A hash of everything a change could overwrite, or be decided on. Not `updated_at`: a deal stored without one reads as
 * changed each time (lib/firestore-crm.ts normalizeClientData).
 */
export function dealRevision(d: ClientRecord): string {
  return sha256(JSON.stringify([
    d.id, d.is_opportunity, d.name, d.company_name, d.client_id, d.title, d.brand, d.disposition, d.doc, d.pitch_value, d.source,
    d.notes, d.next_followup_date, d.web_links, d.assigned_to, d.assigned_to_key, d.is_archived,
  ].map((v) => v ?? null))).slice(0, 16)
}

export function dealRecord(d: ClientRecord): DealRecord {
  return {
    id: d.id,
    ref: d.ref ?? null,
    client: clientOf(d),
    client_id: d.client_id ?? null,
    title: d.title || null,
    brand: d.brand || null,
    stage: stageOf(d),
    value: Number(d.pitch_value) || 0,
    source: d.source || null,
    next_step: nextStepOf(d.notes),
    next_step_date: d.next_followup_date || null,
    web_links: d.web_links ?? [],
    assigned_to: d.assigned_to && d.assigned_to !== "Unassigned" ? d.assigned_to : null,
    archived: d.is_archived === true,
    revision: dealRevision(d),
  }
}

/** One row of a search: enough to tell deals apart. The rest, and the revision, come from reading one by id. */
export type DealRow = Pick<DealRecord, "id" | "ref" | "client" | "title" | "brand" | "stage" | "archived">

/** The deals matching every word of a query, among those given: the caller passes only the deals the person may see. */
export function searchDeals(deals: ClientRecord[], query: string): { matched: number; deals: DealRow[] } {
  const words = plain(query).split(/\s+/).filter(Boolean)
  const hits = deals.filter((d) => {
    const hay = plain([clientOf(d), d.name, d.title, d.brand, d.ref].filter(Boolean).join(" "))
    return words.every((w) => hay.includes(w))
  })
  const rows = hits.slice(0, SEARCH_LIMIT).map((d): DealRow => {
    const { id, ref, client, title, brand, stage, archived } = dealRecord(d)
    return { id, ref, client, title, brand, stage, archived }
  })
  return { matched: hits.length, deals: rows }
}

/** The same words whether no deal has the id, it is an account's, or it is somebody else's deal. */
export const dealNotFound = () => new WorkRefused(`No deal has that id. Search with read_deal. ${NOTHING}`, "not-found")

// ── The client and the double ────────────────────────────────────────────────────────────────────────────────────

/** A client's name, or a title, as two are compared: the CRM's own key, or the plain text when that key is empty. */
const nameKey = (name: string) => organizationNameKey(plain(name)) || plain(name).trim()

/** The shape of an id the CRM makes: 20 letters and digits, with at least one digit. */
const RECORD_ID = /^(?=.*\d)[A-Za-z0-9]{20}$/

/**
 * The client account a name (or an account's id) means, among the accounts given, or null when the CRM has none. Refused
 * when the name fits more than one, unless the deal is linked to one of them already: the caller then gives the id.
 */
export function accountFor(accounts: ClientRecord[], client: string, linked?: string): ClientRecord | null {
  const byId = accounts.find((a) => a.id === client)
  if (byId) return byId
  const named = accounts.filter((a) => clientOf(a) && nameKey(clientOf(a)) === nameKey(client))
  const already = named.find((a) => a.id === linked)
  if (already) return already
  if (named.length > 1) {
    const which = named.slice(0, 5).map((a) => `${clientOf(a)}${a.name && a.name !== clientOf(a) ? `, ${a.name}` : ""} (id ${a.id}, ${a.status})`).join("; ")
    throw new WorkRefused(`More than one client account has that name: ${which}. Ask the person which, then give its id as client. ${NOTHING}`, "ambiguous-client")
  }
  // An id the accounts do not hold is not a company's name.
  if (!named.length && RECORD_ID.test(client)) throw new WorkRefused(`No client account has that id. Give the company's name. ${NOTHING}`, "no-account")
  return named[0] ?? null
}

/** Whether one name's words are all in the other: "Spring film" and "The spring film 2027". */
function sameWords(a: string, b: string): boolean {
  const [x, y] = [a, b].map((s) => new Set(nameKey(s).split(" ").filter(Boolean)))
  const within = (p: Set<string>, q: Set<string>) => p.size > 0 && [...p].every((w) => q.has(w))
  return within(x, y) || within(y, x)
}

/**
 * The deals that may be this same work: the same client, by account or by name, and a title that says the same, or none.
 * Closed and archived ones count. Only ever over the deals the person may see.
 */
export function dealsAlike(deals: ClientRecord[], add: { client: string; title: string }, account: ClientRecord | null): ClientRecord[] {
  return deals.filter((d) => {
    const theirs = (!!account && d.client_id === account.id) || sameWords(clientOf(d), account ? clientOf(account) : add.client)
    return theirs && (!d.title?.trim() || sameWords(d.title, add.title))
  })
}

export function alikeDealRefusal(alike: ClientRecord[]): WorkRefused {
  const which = alike.slice(0, 5).map((d) => {
    const r = dealRecord(d)
    return `${r.title ?? "Untitled"} for ${r.client} (${r.ref ? `${r.ref}, ` : ""}id ${r.id}, ${r.stage}${r.archived ? ", archived" : ""})`
  }).join("; ")
  return new WorkRefused(`There may already be a deal for this work: ${which}. Ask the person. If it is the same work, change that deal with update_deal; if not, call again with different_work true. ${NOTHING}`, "possible-duplicate", loggableId(alike[0].id))
}

// ── What is written ──────────────────────────────────────────────────────────────────────────────────────────────

/** The links to store: one the deal holds already stays as it is, and a new one is checked as a task's is (checkWebLinks). */
export function dealLinks(held: readonly string[], given: readonly string[]): string[] {
  return [...new Set(given.flatMap((l) => (held.includes(l) ? [l] : checkWebLinks([l]))))]
}

/**
 * The confidence (`doc`) that goes with a stage move, as the admin's board sets it (hooks/useClientHandlers.ts): 100% on a
 * win, which is what makes it count in the reports, and 25% on a loss or a win taken back to proposal.
 */
function confidenceFor(from: Disposition, to: Disposition): DOC | undefined {
  if (to === "closed_won") return "100"
  return to === "closed_lost" || (from === "closed_won" && to === "proposal") ? "25" : undefined
}

/** A deal's client fields: the account it is linked to, or a name alone. */
const clientFields = (account: ClientRecord | null, client: string) => ({ company_name: account ? clientOf(account) : client, client_id: account?.id })

/**
 * The new record, as the admin's form saves one for the same client: at the form's defaults, with the account's contact
 * people copied. The assignee is the person, by their roster name; the store stamps both owners' keys from there.
 */
export function newDeal(c: CheckedCreateDeal, account: ClientRecord | null, assignee: string): NewClient & { company_name: string } {
  const contacts = (account?.contacts ?? []).map((x, i) => ({ ...x, id: `contact_${i + 1}` }))
  const primary = contacts.find((x) => x.is_primary) ?? contacts[0]
  const { company_name, client_id } = clientFields(account, c.client)
  return {
    name: [primary?.first_name, primary?.last_name].filter(Boolean).join(" ") || company_name,
    company_name,
    ...(client_id ? { client_id } : {}),
    title: c.title,
    email: primary?.email || account?.email || "",
    phone: primary?.phone || account?.phone || "",
    contacts,
    status: "prospect",
    brand: c.brand as NewClient["brand"],
    pitch_value: c.value ?? 0,
    source: c.source ?? "",
    next_followup_date: c.nextStepDate ?? "",
    notes: withNextStep("", c.nextStep ?? ""),
    web_links: dealLinks([], c.webLinks ?? []),
    docs: [],
    assigned_to: assignee,
    is_opportunity: true,
    disposition: c.stage,
    doc: "25",
  }
}

/**
 * What an update writes: only the fields that differ from the deal as it stands, with each change before and after under
 * the name a caller uses. `account`: the account the new client name means, or null for a name alone.
 */
export function dealUpdates(d: ClientRecord, c: CheckedUpdateDeal, account: ClientRecord | null): { updates: Record<string, unknown>; changes: Change[] } {
  const now = dealRecord(d)
  const updates: Record<string, unknown> = {}
  const changes: Change[] = []
  const change = (field: string, before: unknown, after: unknown, stored: Record<string, unknown>) => {
    if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return
    changes.push({ field, before: before ?? null, after: after ?? null, winner: "crm" })
    Object.assign(updates, stored)
  }
  if (c.client !== undefined) {
    const same = !account && nameKey(c.client) === nameKey(now.client)
    // The client as it stands keeps its link: the account may only have been renamed since.
    const { company_name, client_id } = same ? { company_name: c.client, client_id: d.client_id } : clientFields(account, c.client)
    // Null takes the old account's link off the deal (lib/firestore-crm.ts updateDocument).
    const link = { client_id: client_id ?? null }
    change("client_id", now.client_id, client_id, link)
    // The name on the card is the contact's when there is one; it follows the client only when it was the client's.
    change("client", now.client, company_name, { company_name, ...link, ...(d.name === d.company_name || !d.name ? { name: company_name } : {}) })
  }
  if (c.title !== undefined) change("title", now.title, c.title, { title: c.title })
  if (c.brand !== undefined) change("brand", now.brand, c.brand, { brand: c.brand })
  if (c.stage !== undefined && c.stage !== now.stage) {
    change("stage", now.stage, c.stage, { disposition: c.stage })
    const doc = confidenceFor(now.stage, c.stage)
    if (doc) change("confidence", d.doc, doc, { doc })
  }
  if (c.value !== undefined) change("value", now.value, c.value, { pitch_value: c.value })
  if (c.source !== undefined && c.source !== now.source) {
    coldRefusal(d.source, c.source)
    change("source", now.source, c.source, { source: c.source })
  }
  if (c.nextStep !== undefined) change("next_step", now.next_step, c.nextStep || null, { notes: withNextStep(d.notes, c.nextStep) })
  if (c.nextStepDate !== undefined) change("next_step_date", now.next_step_date, c.nextStepDate || null, { next_followup_date: c.nextStepDate })
  if (c.webLinks !== undefined) {
    const links = dealLinks(now.web_links, c.webLinks)
    change("web_links", now.web_links, links, { web_links: links })
  }
  return { updates, changes }
}

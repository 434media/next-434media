// Taking the phone's contacts back out of the CRM (TSK-217): what goes, what is trimmed and what is held. Pure planning
// over what ./phone-contacts-unwind-server.ts reads; nothing here reads or writes.
//
// Phone people are stored people with a `google` link, an address book, or the source `google_contacts`.
//   - In the CRM and business: kept, trimmed to name, email, phone, title and company (./contact-trim.ts), and the Google
//     link and the address-book copy go. Their company links stay.
//   - In the CRM and personal, or in the Lookup: deleted, with their email claims, links, history, triage and merge records.
//   - Merged away: they follow the record they were merged into, because the read layer resolves their id to it. Kept: the
//     copy stays as that pointer, trimmed. Deleted: the whole merge group goes together, or none of it does.
// A company in the Lookup goes when it was made from the phone's company field, or is linked only to people being deleted
// and came from nowhere else. A company in the CRM goes only when it is stored `private` (only the founder sees it) and is
// empty: no one linked to it, no website, no role, no old-list record and nothing that refers to it. One that a business
// record already names is shown to everyone signed in; its stored mark is set to match. Any other private one is held.
//
// The Cleanup's stored plans (crm_cleanup_runs) hold phone notes and contact details: those fields are erased, and the run
// is closed, so it can no longer be undone or gone on with. Its counts and its record ids stay.
//
// Held, never deleted: a record that stands in for one on an old list (deleting it would bring the old one back into the
// CRM), one that something else refers to, and every member of a merge group with such a record in it.
//
// The fingerprint covers each record with its action and `updated_at`, and every record that goes with it. Counts are all
// that leaves the server: `summarize` returns no id, name or address.

import { createHash } from "node:crypto"
import type { Activity, Affiliation, LookupReason, Organization, Person } from "@/types/core-model"
import { planContactTrim } from "./contact-trim"
import { emailClaimId, safeDocId } from "./firestore-util"
import { normalizeEmail } from "./identity"
import { isInLookup, normalizeArchivedMark } from "./lookup-mark"
import type { PersonTrimPlan } from "./service"
import { effectiveVisibility } from "./visibility"

/** Where a reference that holds a record is stored. */
export const REFERENCE_KINDS = ["tasks", "deals", "projects", "decisions", "send_approvals", "messages", "inquiries", "consent"] as const
export type ReferenceKind = (typeof REFERENCE_KINDS)[number]

export const PERSON_HOLDS = ["old_list_record", "referenced", "merged_with_a_kept_record", "merge_target_missing", "personal_copy_of_a_kept_person"] as const
export type PersonHold = (typeof PERSON_HOLDS)[number]
export const COMPANY_HOLDS = ["old_list_record", "referenced", "merged", "private_in_use"] as const
export type CompanyHold = (typeof COMPANY_HOLDS)[number]

export interface UnwindInput {
  people: Person[]
  organizations: Organization[]
  affiliations: Affiliation[]
  activities: Activity[]
  /** `id` is the document's id. */
  triage: { id: string; activity_id: string; person_id?: string; lead_id?: string }[]
  merges: { id: string; kept_id: string; absorbed_id: string }[]
  email_claims: { id: string; person_id: string }[]
  domain_claims: { id: string; organization_id: string }[]
  /** Stored records the read layer shows in place of one from an old list, by any route (`supersedes`, email, domain). */
  old_list_ids: ReadonlySet<string>
  /** Whole stored documents that may name a person or a company, by id or by address. */
  references: { kind: ReferenceKind; data: unknown }[]
  /** Document ids of the phone arrivals still waiting, and of the retired write-back's log. */
  arrivals: string[]
  writes: string[]
  /** Companies the CRM shows as business, whatever their stored visibility says (./assemble.ts). */
  shown_business: ReadonlySet<string>
  /** Stored parts of Cleanup plans that hold a phone note or contact details. `id` is `<run>/<part>`; `hash` is of the whole part. */
  cleanup_parts: { id: string; hash: string }[]
}

/** What is erased from a Cleanup plan's items: the phone note, and a person's name and address. */
export const CLEANUP_TEXT_FIELDS = ["note", "name", "email"] as const
const holdsText = (item: Record<string, unknown>) => CLEANUP_TEXT_FIELDS.some((f) => f in item)
export const cleanupPartHash = (items: unknown): string => createHash("sha256").update(JSON.stringify(items ?? null)).digest("hex")
export const cleanupPartHoldsText = (items: Record<string, unknown>[]): boolean => items.some(holdsText)
export const withoutCleanupText = (items: Record<string, unknown>[]): Record<string, unknown>[] =>
  items.map((item) => Object.fromEntries(Object.entries(item).filter(([k]) => !(CLEANUP_TEXT_FIELDS as readonly string[]).includes(k))))

export type PersonAction = "delete" | "trim" | "keep" | "hold"
export type CompanyAction = "delete" | "open" | "keep" | "hold"
export type CompanyRule = "phone_note" | "only_deleted_phone_people" | "empty_private"
export type CompanyKept = "linked_to_others" | "linked_to_someone_already_gone" | "no_links" | "other_origin"

interface PersonDecision {
  action: PersonAction
  at: string
  merged: boolean
  holds: PersonHold[]
  references: ReferenceKind[]
}
interface CompanyDecision {
  action: CompanyAction
  at: string
  rule?: CompanyRule
  kept?: CompanyKept
  holds: CompanyHold[]
  references: ReferenceKind[]
}

/**
 * One step of the run, done in one transaction. `deps` names every other document it may delete or unlink, as
 * `<kind>:<document id>`: the run refuses a step that finds one the founder's dry run did not count.
 */
export interface UnwindUnit {
  kind: "company" | "people" | "trim" | "open" | "erase"
  /** Each record and its `updated_at`. `people` is a whole merge group; `erase` is one part of a Cleanup plan and its hash. */
  records: { id: string; at: string }[]
  deps: string[]
}

export interface UnwindPlan {
  people: Map<string, PersonDecision>
  companies: Map<string, CompanyDecision>
  /** In the order they are done: companies while everyone linked to them is still stored, then deletions, trims, and the rest. */
  units: UnwindUnit[]
  fingerprint: string
}

export const isPhonePerson = (p: Pick<Person, "google" | "address_book" | "source">): boolean =>
  Boolean(p.google || p.address_book) || p.source === "google_contacts"

/** The trim of ./contact-trim.ts, with the Google link and the address-book copy gone too. Null when nothing is left to do. */
export function planUnwindTrim(person: Person, activities: Activity[], by: { actor: string; at: string }): PersonTrimPlan | null {
  const base = planContactTrim(person, activities, by)
  if (!person.google && !person.address_book) return base
  const summary = "Google Contacts link and address-book copy removed."
  return {
    patch: { ...base?.patch, google: undefined, address_book: undefined, address_book_edited_at: undefined },
    activities: base?.activities ?? [],
    removed: base?.removed ?? [],
    entry: base
      ? { ...base.entry, summary: `${base.entry.summary} ${summary}` }
      : {
          type: "record_edit",
          source: "manual",
          occurred_at: by.at,
          contact: { name: person.name, ...(person.emails[0] ? { email: person.emails[0] } : {}) },
          person_id: person.id,
          summary,
          visibility: effectiveVisibility(person),
          created_by: by.actor,
        },
  }
}

/** Every string anywhere in a stored document. */
function strings(value: unknown, each: (s: string) => void): void {
  if (typeof value === "string") each(value)
  else if (Array.isArray(value)) for (const v of value) strings(v, each)
  // Plain objects only: a Timestamp or a document reference holds no text.
  else if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) for (const v of Object.values(value)) strings(v, each)
}

const group = <T>(rows: T[], key: (row: T) => string | undefined): Map<string, T[]> => {
  const out = new Map<string, T[]>()
  for (const row of rows) {
    const k = key(row)
    if (!k) continue
    const held = out.get(k)
    if (held) held.push(row)
    else out.set(k, [row])
  }
  return out
}

/** Which references name each record, by its id, its address, or the hash of its address (a decision's `contact`). */
function referencesTo(input: UnwindInput): Map<string, Set<ReferenceKind>> {
  const out = new Map<string, Set<ReferenceKind>>()
  const note = (id: string, kind: ReferenceKind) => void out.set(id, (out.get(id) ?? new Set()).add(kind))
  const ids = new Set([...input.people, ...input.organizations].map((r) => r.id))
  const byAddress = new Map<string, Set<string>>()
  for (const p of input.people) {
    for (const e of p.emails) for (const k of [e, emailClaimId(e)]) byAddress.set(k, (byAddress.get(k) ?? new Set()).add(p.id))
    if (p.consent.email.status === "granted") note(p.id, "consent")
  }
  const scan = (data: unknown, kind: ReferenceKind) =>
    strings(data, (s) => {
      if (s.length > 400) return
      const id = s.replace(/^(?:person|organization|contact):/, "")
      if (ids.has(id)) note(id, kind)
      // An address, or its hash: normalizeEmail gives nothing for a hash.
      for (const p of byAddress.get(normalizeEmail(id) || id) ?? []) note(p, kind)
    })
  for (const r of input.references) scan(r.data, r.kind)
  const personOf = new Map(input.activities.map((a) => [safeDocId(a.id), a.person_id]))
  for (const a of input.activities) {
    const inquiry = a.type === "form_submission" || a.type === "prospect_found"
    if (a.email) scan([a.email.from, a.email.to, a.email.cc, a.email.reply_to, a.contact.email], "messages")
    if (a.type === "email" && a.person_id) note(a.person_id, "messages")
    if (inquiry) scan([a.person_id, a.contact.email], "inquiries")
    // A company's own message or inquiry, on no person's record: nothing else would hold it.
    if (a.organization_id && !a.person_id && (a.email || a.type === "email" || inquiry)) note(a.organization_id, inquiry ? "inquiries" : "messages")
  }
  for (const t of input.triage) {
    if (!t.person_id) continue
    if (t.lead_id) note(t.person_id, "deals")
    // A decision on an arrival that is not in this person's own history, such as one read from an old list: without the
    // decision, that arrival is back in the inbox.
    if (personOf.get(safeDocId(t.activity_id)) !== t.person_id && !t.activity_id.startsWith("gc:")) note(t.person_id, "inquiries")
  }
  return out
}

export function planUnwind(input: UnwindInput): UnwindPlan {
  const byId = new Map(input.people.map((p) => [p.id, p]))
  const referenced = referencesTo(input)
  const refs = (id: string) => REFERENCE_KINDS.filter((k) => referenced.get(id)?.has(k))
  const activitiesOf = group(input.activities, (a) => a.person_id)
  const claimsOf = group(input.email_claims, (c) => c.person_id)
  const linksOf = group(input.affiliations, (a) => a.person_id)
  const triageOf = group(input.triage, (t) => t.person_id)
  const triageByActivity = group(input.triage, (t) => safeDocId(t.activity_id))
  const onOldList = (r: Person | Organization) => input.old_list_ids.has(r.id) || Boolean(r.supersedes?.length) || r.legacy_refs.length > 0

  // ── People, a merge group at a time ──
  const rootOf = (p: Person): Person | null => {
    const seen = new Set<string>()
    let at: Person | undefined = p
    while (at?.merged_into) {
      if (seen.has(at.id)) return null
      seen.add(at.id)
      at = byId.get(at.merged_into)
    }
    return at ?? null
  }
  const people = new Map<string, PersonDecision>()
  const decide = (p: Person, action: PersonAction, holds: PersonHold[] = [], references: ReferenceKind[] = []) =>
    void people.set(p.id, { action, at: p.updated_at, merged: Boolean(p.merged_into), holds, references })
  const trimOrKeep = (p: Person) => decide(p, planUnwindTrim(p, activitiesOf.get(p.id) ?? [], { actor: "", at: "" }) ? "trim" : "keep")
  const groups = new Map<string, Person[]>()
  for (const p of input.people) {
    const root = rootOf(p)
    if (root) groups.set(root.id, [...(groups.get(root.id) ?? []), p])
    else if (isPhonePerson(p)) decide(p, "hold", ["merge_target_missing"])
  }
  const doomed: Person[][] = []
  for (const [rootId, members] of groups) {
    const root = byId.get(rootId) as Person
    const phone = members.filter(isPhonePerson)
    if (!phone.length) continue
    if (!isPhonePerson(root) || !(isInLookup(root) || root.relationship === "personal")) {
      for (const p of phone) {
        // A personal (or Lookup) copy merged into someone who stays: deleting it would break the id, keeping it is his call.
        if (p !== root && (p.relationship === "personal" || isInLookup(p))) decide(p, "hold", ["personal_copy_of_a_kept_person"])
        else trimOrKeep(p)
      }
      continue
    }
    const own = new Map(members.map((p) => [p.id, { old: onOldList(p), refs: refs(p.id) }]))
    const blocked = phone.length < members.length || [...own.values()].some((h) => h.old || h.refs.length)
    if (!blocked) doomed.push(members)
    for (const p of phone) {
      const h = own.get(p.id)!
      const holds: PersonHold[] = [...(h.old ? (["old_list_record"] as const) : []), ...(h.refs.length ? (["referenced"] as const) : [])]
      if (blocked) decide(p, "hold", holds.length ? holds : ["merged_with_a_kept_record"], h.refs)
      else decide(p, "delete")
    }
  }
  const goes = (id: string) => people.get(id)?.action === "delete"

  // ── Companies in the Lookup ──
  // Who a company was ever linked to: its links, current or ended, and the links any Lookup mark says it ended.
  const linked = new Map<string, Set<string>>()
  const link = (org: string, person: string) => void linked.set(org, (linked.get(org) ?? new Set()).add(person))
  for (const a of input.affiliations) link(a.organization_id, a.person_id)
  for (const r of [...input.people, ...input.organizations])
    for (const m of [r.archived, r.restored_by_run?.mark]) for (const l of m?.before.ended_links ?? []) link(l.organization_id, l.person_id)
  const mergedInto = new Set(input.organizations.map((o) => o.merged_into).filter(Boolean))
  const activitiesAt = group(input.activities, (a) => a.organization_id)
  const linksAt = group(input.affiliations, (a) => a.organization_id)
  const claimsAt = group(input.domain_claims, (c) => c.organization_id)
  const companies = new Map<string, CompanyDecision>()
  for (const o of input.organizations) {
    const mark = normalizeArchivedMark(o.archived)
    if (!mark) {
      if (o.visibility !== "private" || o.merged_into) continue
      const references = refs(o.id)
      const inUse = Boolean(o.domain || o.roles.length || o.own || linksAt.get(o.id)?.some((a) => a.active !== false))
      const holds: CompanyHold[] = [
        ...(onOldList(o) ? (["old_list_record"] as const) : []),
        ...(references.length ? (["referenced"] as const) : []),
        ...(mergedInto.has(o.id) ? (["merged"] as const) : []),
        ...(inUse ? (["private_in_use"] as const) : []),
      ]
      const base = { at: o.updated_at, references: [] as ReferenceKind[], holds: [] as CompanyHold[] }
      if (input.shown_business.has(o.id)) companies.set(o.id, { ...base, action: "open" })
      else if (holds.length) companies.set(o.id, { ...base, action: "hold", holds, references })
      else companies.set(o.id, { ...base, action: "delete", rule: "empty_private" })
      continue
    }
    const put = (d: Partial<CompanyDecision> & { action: CompanyAction }) => void companies.set(o.id, { at: o.updated_at, holds: [], references: [], ...d })
    const note = mark.reason === "phone-note"
    if (!note) {
      const who = [...(linked.get(o.id) ?? [])]
      if (!who.length) put({ action: "keep", kept: "no_links" })
      else if (who.some((id) => byId.has(id) && !goes(id))) put({ action: "keep", kept: "linked_to_others" })
      // Nobody stored to tell where the company came from.
      else if (who.some((id) => !byId.has(id))) put({ action: "keep", kept: "linked_to_someone_already_gone" })
      // Saved from an old list, or made by an add run from the inbox scan.
      else if (onOldList(o) || o.saved_by_run) put({ action: "keep", kept: "other_origin" })
      if (companies.has(o.id)) continue
    }
    const references = refs(o.id)
    const holds: CompanyHold[] = [
      ...(onOldList(o) ? (["old_list_record"] as const) : []),
      ...(references.length ? (["referenced"] as const) : []),
      ...(o.merged_into || mergedInto.has(o.id) ? (["merged"] as const) : []),
    ]
    put({ action: holds.length ? "hold" : "delete", rule: note ? "phone_note" : "only_deleted_phone_people", holds, references })
  }

  // ── What goes with each record ──
  const mergesOf = new Map<string, string[]>()
  for (const m of input.merges) for (const id of new Set([m.kept_id, m.absorbed_id])) mergesOf.set(id, [...(mergesOf.get(id) ?? []), m.id])
  const withTriage = (a: Activity) => [`activity:${safeDocId(a.id)}`, ...(triageByActivity.get(safeDocId(a.id)) ?? []).map((t) => `triage:${t.id}`)]
  const unit = (kind: UnwindUnit["kind"], records: (Person | Organization)[], deps: string[]): UnwindUnit => ({
    kind,
    records: records.map((r) => ({ id: r.id, at: r.updated_at })).sort((a, b) => a.id.localeCompare(b.id)),
    deps: [...new Set(deps)].sort(),
  })
  const first = (u: UnwindUnit) => u.records[0].id
  const sorted = (units: UnwindUnit[]) => units.sort((a, b) => first(a).localeCompare(first(b)))
  const units = [
    ...sorted(
      input.organizations
        .filter((o) => companies.get(o.id)?.action === "delete")
        .map((o) =>
          unit("company", [o], [
            ...(claimsAt.get(o.id) ?? []).map((c) => `domain_claim:${c.id}`),
            ...(linksAt.get(o.id) ?? []).map((a) => `affiliation:${a.id}`),
            ...(mergesOf.get(o.id) ?? []).map((id) => `merge:${id}`),
            // An entry on a person's record is theirs: only the company comes off it.
            ...(activitiesAt.get(o.id) ?? []).flatMap((a) => (a.person_id ? [`unlink:${safeDocId(a.id)}`] : withTriage(a))),
          ]),
        ),
    ),
    ...sorted(
      doomed.map((members) =>
        unit("people", members, members.flatMap((p) => [
          ...(claimsOf.get(p.id) ?? []).map((c) => `email_claim:${c.id}`),
          ...(linksOf.get(p.id) ?? []).map((a) => `affiliation:${a.id}`),
          ...(mergesOf.get(p.id) ?? []).map((id) => `merge:${id}`),
          ...(activitiesOf.get(p.id) ?? []).flatMap(withTriage),
          ...(triageOf.get(p.id) ?? []).map((t) => `triage:${t.id}`),
        ])),
      ),
    ),
    ...sorted(input.people.filter((p) => people.get(p.id)?.action === "trim").map((p) => unit("trim", [p], []))),
    ...sorted(input.organizations.filter((o) => companies.get(o.id)?.action === "open").map((o) => unit("open", [o], []))),
    ...sorted(input.cleanup_parts.map((c): UnwindUnit => ({ kind: "erase", records: [{ id: c.id, at: c.hash }], deps: [] }))),
  ]

  const lines = [
    ...[...people].map(([id, d]) => ["person", id, d.action, d.holds.join("+"), d.references.join("+"), d.at]),
    ...[...companies].map(([id, d]) => ["company", id, d.action, d.rule ?? d.kept ?? "", [...d.holds, ...d.references].join("+"), d.at]),
    ...units.flatMap((u) => u.deps.map((d) => ["with", first(u), d])),
    ...input.cleanup_parts.map((c) => ["cleanup", c.id, "erase", c.hash]),
    ...input.arrivals.map((id) => ["arrival", id, "delete"]),
    ...input.writes.map((id) => ["write", id, "delete"]),
  ]
  const fingerprint = createHash("sha256")
    .update(`phone-contacts-unwind/2\n${lines.map((l) => JSON.stringify(l)).sort().join("\n")}`)
    .digest("hex")
  return { people, companies, units, fingerprint }
}

// ── The counts ──────────────────────────────────────────────────────────────────────────────────────────────────

type Counts<K extends string> = Partial<Record<K, number>>

interface HeldCounts<K extends string> {
  total: number
  /** A record held for two reasons counts under each. */
  by_reason: Counts<K>
  by_reference: Counts<ReferenceKind>
}

export interface UnwindCounts {
  people: {
    phone_people: number
    delete: { total: number; personal_in_crm: number; in_lookup: number; in_lookup_by_reason: Counts<LookupReason> }
    /** `typed_notes`: those keeping notes someone typed in the CRM. */
    trim: { total: number; typed_notes: number }
    /** Business people in the CRM with nothing left to trim. */
    already_trimmed: number
    held: HeldCounts<PersonHold>
    not_from_the_phone: { in_crm: number; in_lookup: number; personal_in_crm: number }
  }
  /** Records merged into another: counted here and nowhere above. */
  merged_away: { phone_people: number; delete: number; trim: number; already_trimmed: number; held: HeldCounts<PersonHold>; not_from_the_phone: number }
  organizations: {
    delete: { total: number; by_rule: Counts<CompanyRule>; linked_to_someone_kept: number }
    held: HeldCounts<CompanyHold>
    kept_in_lookup: { total: number; by_reason: Counts<CompanyKept> }
    /** Stored `private`, already shown as business: the mark is set to match. */
    open: number
    in_crm: number
  }
  /** What goes with the deleted records. `activities_unlinked` stay on a person's record, without the company. */
  with_deleted: {
    email_claims: number
    domain_claims: number
    affiliations: number
    activities: number
    activities_by_type: Counts<Activity["type"]>
    activities_unlinked: number
    triage: number
    merges: number
  }
  /** Not touched by this run; each needs a decision before the personal filter is removed. */
  left_behind: {
    phone_activities_without_a_person: number
    dismissed_arrival_decisions: number
    private_organizations_in_crm: number
    /** Lookup records only the founder sees. They stay hidden from everyone else. */
    personal_people_in_lookup: number
    private_organizations_in_lookup: number
    lookup_marks_naming_a_deleted_link: number
    history_naming_a_contact: number
    history_naming_a_deleted_company: number
  }
}

const tally = <K extends string>(keys: Iterable<K>): Counts<K> => {
  const out: Counts<K> = {}
  for (const k of keys) out[k] = (out[k] ?? 0) + 1
  return out
}

export function summarize(input: UnwindInput, plan: UnwindPlan): UnwindCounts {
  const held = <K extends string>(rows: { holds: K[]; references: ReferenceKind[] }[]): HeldCounts<K> => ({
    total: rows.length,
    by_reason: tally(rows.flatMap((r) => r.holds)),
    by_reference: tally(rows.flatMap((r) => r.references)),
  })
  const rows = input.people.map((person) => ({ person, d: plan.people.get(person.id) }))
  const activitiesOf = group(input.activities, (a) => a.person_id)
  const of = (merged: boolean, action: PersonAction) => rows.filter((r) => Boolean(r.person.merged_into) === merged && r.d?.action === action)
  const others = rows.filter((r) => !r.d).map((r) => r.person)
  const live = others.filter((p) => !p.merged_into)
  const gone = of(false, "delete").map((r) => r.person)
  const lookupGone = gone.filter((p) => isInLookup(p))

  const deps = new Map<string, Set<string>>()
  for (const u of plan.units)
    for (const d of u.deps) {
      const at = d.indexOf(":")
      deps.set(d.slice(0, at), (deps.get(d.slice(0, at)) ?? new Set()).add(d.slice(at + 1)))
    }
  const count = (kind: string) => deps.get(kind)?.size ?? 0
  const goneActivities = deps.get("activity") ?? new Set<string>()
  const goneLinks = deps.get("affiliation") ?? new Set<string>()
  const deleted = (r: Person | Organization) => plan.people.get(r.id)?.action === "delete" || plan.companies.get(r.id)?.action === "delete"
  const goneCompanies = input.organizations.filter(deleted)
  const keptPeople = new Set(input.people.filter((p) => !deleted(p)).map((p) => p.id))
  const keepsALink = new Set(input.affiliations.filter((a) => keptPeople.has(a.person_id)).map((a) => a.organization_id))
  const companyRows = [...plan.companies.values()]
  const companyOf = (a: CompanyAction) => companyRows.filter((d) => d.action === a)
  const known = new Set(input.people.map((p) => p.id))
  const staying = input.activities.filter((a) => !goneActivities.has(safeDocId(a.id)))
  const goneNames = goneCompanies.map((o) => `${o.name} (`)
  const inCrm = input.organizations.filter((o) => !isInLookup(o) && !o.merged_into)

  return {
    people: {
      phone_people: rows.filter((r) => r.d && !r.person.merged_into).length,
      delete: {
        total: gone.length,
        personal_in_crm: gone.length - lookupGone.length,
        in_lookup: lookupGone.length,
        in_lookup_by_reason: tally(lookupGone.map((p) => p.archived!.reason)),
      },
      trim: {
        total: of(false, "trim").length,
        typed_notes: of(false, "trim").filter(({ person }) => {
          const trim = planUnwindTrim(person, activitiesOf.get(person.id) ?? [], { actor: "", at: "" })
          return Boolean(person.notes) && !(trim && "notes" in trim.patch)
        }).length,
      },
      already_trimmed: of(false, "keep").length,
      held: held(of(false, "hold").map((r) => r.d!)),
      not_from_the_phone: {
        in_crm: live.filter((p) => !isInLookup(p)).length,
        in_lookup: live.filter((p) => isInLookup(p)).length,
        personal_in_crm: live.filter((p) => !isInLookup(p) && p.relationship === "personal").length,
      },
    },
    merged_away: {
      phone_people: rows.filter((r) => r.d && r.person.merged_into).length,
      delete: of(true, "delete").length,
      trim: of(true, "trim").length,
      already_trimmed: of(true, "keep").length,
      held: held(of(true, "hold").map((r) => r.d!)),
      not_from_the_phone: others.length - live.length,
    },
    organizations: {
      delete: {
        total: goneCompanies.length,
        by_rule: tally(companyOf("delete").map((d) => d.rule!)),
        linked_to_someone_kept: goneCompanies.filter((o) => keepsALink.has(o.id)).length,
      },
      held: held(companyOf("hold")),
      kept_in_lookup: { total: companyOf("keep").length, by_reason: tally(companyOf("keep").map((d) => d.kept!)) },
      open: companyOf("open").length,
      in_crm: inCrm.length,
    },
    with_deleted: {
      email_claims: count("email_claim"),
      domain_claims: count("domain_claim"),
      affiliations: count("affiliation"),
      activities: count("activity"),
      activities_by_type: tally(input.activities.filter((a) => goneActivities.has(safeDocId(a.id))).map((a) => a.type)),
      activities_unlinked: [...(deps.get("unlink") ?? [])].filter((id) => !goneActivities.has(id)).length,
      triage: count("triage"),
      merges: count("merge"),
    },
    left_behind: {
      phone_activities_without_a_person: staying.filter((a) => (a.type === "google_contact" || a.type === "address_book_change") && !(a.person_id && known.has(a.person_id))).length,
      dismissed_arrival_decisions: input.triage.filter((t) => t.activity_id.startsWith("gc:") && !deps.get("triage")?.has(t.id)).length,
      private_organizations_in_crm: inCrm.filter((o) => o.visibility === "private" && !["delete", "open"].includes(plan.companies.get(o.id)?.action ?? "")).length,
      personal_people_in_lookup: input.people.filter((p) => isInLookup(p) && !p.merged_into && !deleted(p) && effectiveVisibility(p) === "private").length,
      private_organizations_in_lookup: input.organizations.filter((o) => isInLookup(o) && !o.merged_into && !deleted(o) && o.visibility === "private").length,
      lookup_marks_naming_a_deleted_link: [...input.people, ...input.organizations].filter(
        (r) => !deleted(r) && [r.archived, r.restored_by_run?.mark].some((m) => m?.before.ended_links.some((l) => goneLinks.has(l.id))),
      ).length,
      // ./view-filter.ts leaves these names out only while a personal record is there to hide.
      history_naming_a_contact: staying.filter((a) => a.type === "record_edit" && a.summary.startsWith("Domain cleared: it came from ")).length,
      history_naming_a_deleted_company: staying.filter((a) =>
        (a.change ?? []).some((c) => (c.field === "link_ended" || c.field === "link_added") && [c.before, c.after].some((v) => typeof v === "string" && goneNames.some((n) => v.startsWith(n)))),
      ).length,
    },
  }
}

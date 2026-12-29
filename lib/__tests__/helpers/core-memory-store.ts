// The in-memory core store and lead path the core-model tests run against (no Firestore).

import type { Activity, Affiliation, LookupMark, MergeRecord, Organization, Person, TriageRecord } from "../../../types/core-model"
import type { ActivityInput } from "../../core-model/activity"
import { normalizeEmail, organizationNameKey } from "../../core-model/identity"
import { stageMoveRefusal } from "../../core-model/lifecycle"
import { CoreRuleError, DuplicateError, lookupMarkRefusal, restoredByPatch, type CoreStore, type LeadPath, type LookupMarkOptions, type NewAffiliation, type NewOrganization, type NewPerson, type PersonMergePlan, type PersonTrimPlan } from "../../core-model/service"

export const AT = "2026-11-13T15:00:00.000Z"

// ── An in-memory store that counts every write ─────────────────────────────────────────────────────────────

export class MemoryStore implements CoreStore {
  people = new Map<string, Person>()
  orgs = new Map<string, Organization>()
  affs = new Map<string, Affiliation>()
  activities = new Map<string, Activity>()
  triage = new Map<string, TriageRecord>()
  merges: Omit<MergeRecord, "id">[] = []
  emailIndex = new Map<string, string>()
  domainIndex = new Map<string, string>()
  writes = 0
  private seq = 0
  private id(prefix: string) {
    return `${prefix}${++this.seq}`
  }
  async getPerson(id: string) {
    return this.people.get(id) ?? null
  }
  async findPersonByEmail(email: string) {
    const id = this.emailIndex.get(normalizeEmail(email))
    return id ? (this.people.get(id) ?? null) : null
  }
  async createPerson(input: NewPerson) {
    for (const e of input.emails) {
      const held = this.emailIndex.get(e)
      if (held) throw new DuplicateError(`${e} is held`, held, "person")
    }
    this.writes++
    const p: Person = { ...input, id: this.id("p"), created_at: AT, updated_at: AT }
    this.people.set(p.id, p)
    for (const e of p.emails) this.emailIndex.set(e, p.id)
    return p
  }
  async updatePerson(id: string, patch: Partial<NewPerson>) {
    // As the Firestore store: a client never reverts, whatever path calls it.
    const refusal = stageMoveRefusal(this.people.get(id)?.lifecycle_stage, patch.lifecycle_stage)
    if (refusal) throw new CoreRuleError(refusal, 409)
    for (const e of patch.emails ?? []) {
      const held = this.emailIndex.get(e)
      if (held && held !== id) throw new DuplicateError(`${e} is held`, held, "person")
    }
    this.writes++
    const p = { ...(this.people.get(id) as Person), ...patch, updated_at: AT }
    this.people.set(id, p)
    for (const e of patch.emails ?? []) this.emailIndex.set(e, id)
    return p
  }
  async reassignEmails(emails: string[], personId: string) {
    this.writes++
    for (const e of emails) this.emailIndex.set(e, personId)
  }
  async getOrganization(id: string) {
    return this.orgs.get(id) ?? null
  }
  async findOrganizationByName(name: string) {
    const key = organizationNameKey(name)
    return [...this.orgs.values()].find((o) => !o.domain && !o.merged_into && organizationNameKey(o.name) === key) ?? null
  }
  async findOrganizationByDomain(domain: string) {
    const id = this.domainIndex.get(domain)
    return id ? (this.orgs.get(id) ?? null) : null
  }
  async createOrganization(input: NewOrganization) {
    if (input.domain && this.domainIndex.has(input.domain)) throw new DuplicateError("held", this.domainIndex.get(input.domain) as string, "organization")
    this.writes++
    const o: Organization = { ...input, id: this.id("o"), created_at: AT, updated_at: AT }
    this.orgs.set(o.id, o)
    if (o.domain) this.domainIndex.set(o.domain, o.id)
    return o
  }
  async updateOrganization(id: string, patch: Partial<NewOrganization>) {
    const held = patch.domain ? this.domainIndex.get(patch.domain) : undefined
    if (held && held !== id) throw new DuplicateError("held", held, "organization")
    this.writes++
    const o = { ...(this.orgs.get(id) as Organization), ...patch }
    this.orgs.set(id, o)
    if (patch.domain) this.domainIndex.set(patch.domain, id)
    return o
  }
  async findAffiliation(personId: string, organizationId: string, role: string) {
    return [...this.affs.values()].find((a) => a.person_id === personId && a.organization_id === organizationId && a.role === role) ?? null
  }
  async activeAffiliationsOf(personId: string) {
    return [...this.affs.values()].filter((a) => a.person_id === personId && a.active !== false)
  }
  async createAffiliation(input: NewAffiliation) {
    this.writes++
    const a: Affiliation = { ...input, id: this.id("a"), created_at: AT, updated_at: AT }
    this.affs.set(a.id, a)
    return a
  }
  async updateAffiliation(id: string, patch: Partial<Pick<Affiliation, "role" | "title" | "active">>) {
    this.writes++
    this.affs.set(id, { ...(this.affs.get(id) as Affiliation), ...patch })
  }
  async createActivity(input: ActivityInput) {
    this.writes++
    const a: Activity = { ...input, id: this.id("act"), triaged: false, created_at: AT }
    this.activities.set(a.id, a)
    return a
  }
  async createActivityOnce(id: string, input: ActivityInput) {
    if (this.activities.has(id)) return false
    this.writes++
    this.activities.set(id, { ...input, id, triaged: false, created_at: AT })
    return true
  }
  async getTriage(id: string) {
    return this.triage.get(id) ?? null
  }
  async recordTriage(r: TriageRecord) {
    this.writes++
    this.triage.set(r.id, r)
  }
  async removeTriage(id: string) {
    this.writes++
    this.triage.delete(id)
  }
  async recordMerge(r: Omit<MergeRecord, "id">) {
    this.writes++
    this.merges.push(r)
  }
  /** As the Firestore store: the plan runs on the current reads and every write lands, or none does. */
  async mergePeopleAtomically(keepId: string, absorbId: string, plan: (keep: Person | null, absorb: Person | null) => PersonMergePlan) {
    const decided = plan(this.people.get(keepId) ?? null, this.people.get(absorbId) ?? null)
    const refusal = stageMoveRefusal(this.people.get(keepId)?.lifecycle_stage, decided.keepPatch.lifecycle_stage)
    if (refusal) throw new CoreRuleError(refusal, 409)
    this.writes++
    const kept = { ...(this.people.get(keepId) as Person), ...decided.keepPatch, updated_at: AT } as Person
    for (const [k, v] of Object.entries(decided.keepPatch)) if (v === undefined) delete (kept as unknown as Record<string, unknown>)[k]
    this.people.set(keepId, kept)
    this.people.set(absorbId, { ...(this.people.get(absorbId) as Person), merged_into: keepId, updated_at: AT })
    for (const e of decided.moved) this.emailIndex.set(e, keepId)
    for (const e of kept.emails) this.emailIndex.set(e, keepId)
    this.merges.push(decided.record)
    return kept
  }
  /** As the Firestore store: the plan runs on the current reads and every write lands, or none does. */
  async trimPersonAtomically(id: string, plan: (person: Person | null, activities: Activity[]) => PersonTrimPlan | null) {
    const decided = plan(this.people.get(id) ?? null, [...this.activities.values()].filter((a) => a.person_id === id))
    if (!decided) return null
    this.writes++
    if (Object.keys(decided.patch).length) this.people.set(id, { ...(this.people.get(id) as Person), ...decided.patch, updated_at: AT })
    for (const { id: activityId, patch } of decided.activities) {
      const { body, ...rest } = patch
      this.activities.set(activityId, { ...(this.activities.get(activityId) as Activity), ...rest, ...(body === null ? { body: undefined } : {}) })
    }
    const entry: Activity = { ...decided.entry, id: this.id("act"), triaged: false, created_at: AT }
    this.activities.set(entry.id, entry)
    this.triage.set(entry.id, { id: entry.id, decision: "save", by: decided.entry.created_by ?? "", at: decided.entry.occurred_at, person_id: id })
    return decided
  }
  /** As the Firestore store: checked on the current read, then written; nothing else is touched. */
  async setLookupMark(kind: "person" | "organization", id: string, mark: LookupMark | null, opts?: LookupMarkOptions) {
    const map = (kind === "person" ? this.people : this.orgs) as Map<string, Person | Organization>
    lookupMarkRefusal(map.get(id) ?? null, mark, opts)
    this.writes++
    const next = { ...(map.get(id) as Person | Organization), ...restoredByPatch(map.get(id) ?? null, mark, opts, AT), updated_at: AT } as Person & Organization
    if (mark) next.archived = mark
    else delete next.archived
    map.set(id, next)
  }
}

export class FakeLeadPath implements LeadPath {
  calls: Array<{ person: Person; activity: Activity }> = []
  removed: string[] = []
  constructor(private readonly leadId: string | null = "lead-1", private readonly created = true) {}
  async createLeadFor(person: Person, activity: Activity) {
    this.calls.push({ person, activity })
    return { leadId: this.leadId, created: this.created }
  }
  async removeLead(id: string) {
    this.removed.push(id)
  }
}


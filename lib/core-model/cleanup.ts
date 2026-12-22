// The Cleanup classifier (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The Lookup"; the TSK-117 plan,
// section 2). For every stored Person and Organization it decides whether the record stays in the CRM or moves to the
// Lookup, and why. Pure: no Firestore, no clock, no network. The founder-only plan route
// (app/api/admin/core/cleanup/route.ts) gathers the inputs and stores the result as a plan; nothing here writes, and a
// plan moves nothing until the founder clicks Move on the Cleanup screen. Tested on invented records
// (lib/__tests__/core-model-cleanup.test.ts).
//
// A stored Person stays when any tie holds:
//   source   a lead, client row or contact, deal contact, contact form or AIM record shares an email (tie A);
//   task     a task names them: its next owner, a tagged address or a sent-mail recipient (B);
//   mail     two-way email in the last 12 months, in the CRM's own log or the 434 inbox scan (C). Broadcasts never count;
//   project  a project or event names their email (D);
//   consent  email consent granted and not withdrawn (E);
//   team     a teammate: a 434media.com address, a team member or a sales rep (F);
//   hand     added by a person, not by the phone import or an agent (G);
//   match    the same full name or phone number as a lead, client or project contact, form sender, teammate or inbox
//            correspondent (H). Many phone contacts hold no work email, so the ties above miss them. A shared name keeps
//            a few people too many, which is the safe side;
//   customer their email is on the domain of a current client, open lead or recent customer, or their company as the phone
//            holds it names one (I). The phone's company field is used for notes, so the name may sit inside other words;
//   stage    a lead or a customer. A safety rule: an open lead or a client never moves. If it is the only tie, the
//            counts say so (`stage_only`), because then a tie above is missing and the rule needs fixing first.
// Otherwise it moves: reason `personal` for a personal contact, `not-tied` for the rest.
//
// A stored Organization stays when it is 434's own, a person set it up (roles, capabilities or rates), a client, deal,
// project or task names it (by domain or folded name), the inbox scan found two-way mail with its domain, a staying
// person is linked to it, or a staying person's email is on its domain. A phone-note organization moves even with one staying person linked: no domain, at most one person
// linked, not set up and not named. It was made from the phone's company field, which the founder uses for notes
// (his rule of 2026-12-15). That person's link ends and they keep the text as a note. Anything else moves as
// `not-tied`.

import type { Activity, Affiliation, LookupReason, Organization, Person } from "@/types/core-model"
import { companyNoteKey, domainFromEmail, normalizeDomain, normalizeEmail, organizationNameKey, personNameKeys, phoneKey } from "./identity"
import { isInLookup } from "./lookup-mark"

export type PersonTie = "source" | "task" | "mail" | "project" | "consent" | "team" | "hand" | "match" | "customer" | "stage"
export const PERSON_TIES: PersonTie[] = ["source", "task", "mail", "project", "consent", "team", "hand", "match", "customer", "stage"]

export type OrganizationTie = "own" | "set_up" | "named" | "mail" | "linked" | "domain"
export const ORGANIZATION_TIES: OrganizationTie[] = ["own", "set_up", "named", "mail", "linked", "domain"]

/** What the plan route reads from the old collections and the inbox scan. Every address is normalized here. */
export interface CleanupSources {
  /** Tie A: addresses on leads (every collection), client rows and their contacts, deal contacts, contact forms, AIM. */
  sourceEmails: Iterable<string>
  /** Tie B: Person ids named as a task's next owner. */
  taskPersonIds: Iterable<string>
  /** Tie B: addresses a task names (tagged users, sent-mail recipients). */
  taskEmails: Iterable<string>
  /** Tie C: two-way correspondents from the 434 inbox scan (addresses). */
  twoWayEmails?: Iterable<string>
  /** The same scan's correspondents' company domains: an organization on one stays. */
  twoWayDomains?: Iterable<string>
  /** Tie D: addresses on project and event records (client contacts, vendors, speakers, PM records). */
  projectEmails: Iterable<string>
  /** Tie F: teammates' addresses (team members, sales reps). 434media.com addresses count without being listed. */
  teamEmails: Iterable<string>
  /** Tie H: names and phone numbers on the same records as ties A, D and F, and the inbox scan's names. */
  matchNames?: Iterable<string>
  matchPhones?: Iterable<string>
  /** Tie I: companies that are clients, open leads or recent customers now: names, and domains (or websites, emails). */
  currentNames?: Iterable<string>
  currentDomains?: Iterable<string>
  /** Organizations a client, deal, project or task names: domains (or websites) and names. */
  namedDomains: Iterable<string>
  namedOrganizations: Iterable<string>
}

export interface CleanupDecision {
  kind: "person" | "organization"
  id: string
  /** Display only; never stored in a plan document outside the founder's view. */
  name: string
  decision: "stay" | "move"
  /** Why it stays (every tie that holds). Empty when it moves. */
  ties: string[]
  /** Why it moves. Absent when it stays. */
  reason?: LookupReason
  /** For a person: personal or business, so the counts can say which. */
  relationship?: "personal" | "business"
  /** For a moving organization: active links to people who stay, ended by the move. */
  end_links?: string[]
  /** For a moving phone-note organization: the people who stay and keep its name as a note. */
  note_people?: string[]
}

export interface CleanupCounts {
  people: { stored: number; stay: number; move: number; move_personal: number; move_business: number }
  /** How many staying people hold each tie (a person can hold several). */
  people_ties: Record<PersonTie, number>
  /** People kept only by the stage rule: a lead or customer no other tie holds. Not 0 means a tie is missing. */
  stage_only: number
  organizations: { stored: number; stay: number; move: number; move_phone_note: number; move_not_tied: number }
  organization_ties: Record<OrganizationTie, number>
  links_ended: number
  notes_kept: number
  /** Records already in the Lookup, left as they are. */
  already_in_lookup: { people: number; organizations: number }
}

export interface CleanupPlan {
  people: CleanupDecision[]
  organizations: CleanupDecision[]
  counts: CleanupCounts
}

/** Notes the founder typed in the phone's company field: job titles, family words, punctuation that lists things. */
const NOTE_WORDS =
  /\b(ceo|cfo|coo|cto|vp|founder|co[- ]?founder|president|director|manager|owner|partner|treasurer|secretary|superintendent|principal|teacher|coach|desk|security|assistant|intern|friend|mom|dad|wife|husband|cousin|uncle|aunt|neighbor|realtor|doctor|dentist|lawyer|plumber|painter|contractor)\b|,|\//i

/** Whether an organization's name reads like a note rather than a company (the plan's Appendix A rule). */
export function notesLikeName(name: unknown): boolean {
  return typeof name === "string" && NOTE_WORDS.test(name)
}

const TWELVE_MONTHS_MS = 365 * 24 * 60 * 60 * 1000

/** Addresses with mail both ways in the 12 months before `now`, from the CRM's own log. Broadcasts never count. */
export function twoWayFromActivities(activities: Activity[], now: string): Set<string> {
  const since = Date.parse(now) - TWELVE_MONTHS_MS
  const sentTo = new Set<string>()
  const heardFrom = new Set<string>()
  for (const a of activities) {
    const mail = a.email
    if (!mail || mail.broadcast || mail.path === "broadcast") continue
    const at = Date.parse(a.occurred_at)
    if (!Number.isFinite(at) || at < since) continue
    if (mail.direction === "sent") for (const to of [...mail.to, ...mail.cc]) sentTo.add(normalizeEmail(to))
    else heardFrom.add(normalizeEmail(mail.from))
  }
  return new Set([...sentTo].filter((e) => e && heardFrom.has(e)))
}

/** Added by the phone import or an agent, not by a person (tie G reads the opposite). */
function addedByMachine(p: Person): boolean {
  const by = (p.added_by ?? "").trim().toLowerCase()
  if (!by) return true
  if (p.source === "google_contacts" || by === "google-contacts-sync") return true
  return /agent|sync|apollo|poli|import|system|cron/.test(by)
}

const lowerSet = (xs: Iterable<string> | undefined, norm: (s: string) => string) => {
  const out = new Set<string>()
  for (const x of xs ?? []) {
    const v = norm(x)
    if (v) out.add(v)
  }
  return out
}

const isStoredLive = (r: { read_only?: boolean; merged_into?: string }) => !r.read_only && !r.merged_into

/**
 * The plan: a decision for every stored Person and Organization not already in the Lookup. `view` is the whole
 * assembled view (every record, unfiltered); the route reads it as the founder. `now` is an ISO time, for the 12-month
 * mail window.
 */
export function classifyCleanup(
  view: { people: Person[]; organizations: Organization[]; affiliations: Affiliation[]; activities: Activity[] },
  sources: CleanupSources,
  now: string,
): CleanupPlan {
  const sourceEmails = lowerSet(sources.sourceEmails, normalizeEmail)
  const taskPersonIds = new Set(Array.from(sources.taskPersonIds ?? []).filter(Boolean))
  const taskEmails = lowerSet(sources.taskEmails, normalizeEmail)
  const twoWay = twoWayFromActivities(view.activities, now)
  for (const e of lowerSet(sources.twoWayEmails, normalizeEmail)) twoWay.add(e)
  const projectEmails = lowerSet(sources.projectEmails, normalizeEmail)
  const teamEmails = lowerSet(sources.teamEmails, normalizeEmail)
  const matchNames = new Set(Array.from(sources.matchNames ?? []).flatMap(personNameKeys))
  const matchPhones = lowerSet(sources.matchPhones, phoneKey)
  const currentNames = Array.from(lowerSet(sources.currentNames, companyNoteKey))
  const currentDomains = lowerSet(sources.currentDomains, (d) => normalizeDomain(d) || domainFromEmail(d))
  const orgNames = new Map(view.organizations.map((o) => [o.id, companyNoteKey(o.name)]))
  const atCurrent = new Set<string>()
  for (const a of view.affiliations) {
    const at = a.active === false ? "" : orgNames.get(a.organization_id)
    if (at && currentNames.some((n) => at.includes(n))) atCurrent.add(a.person_id)
  }
  const namedDomains = lowerSet(sources.namedDomains, (d) => normalizeDomain(d) || domainFromEmail(d))
  const namedNames = lowerSet(sources.namedOrganizations, organizationNameKey)
  const mailDomains = lowerSet(sources.twoWayDomains, (d) => normalizeDomain(d) || domainFromEmail(d))

  const counts: CleanupCounts = {
    people: { stored: 0, stay: 0, move: 0, move_personal: 0, move_business: 0 },
    people_ties: Object.fromEntries(PERSON_TIES.map((t) => [t, 0])) as Record<PersonTie, number>,
    stage_only: 0,
    organizations: { stored: 0, stay: 0, move: 0, move_phone_note: 0, move_not_tied: 0 },
    organization_ties: Object.fromEntries(ORGANIZATION_TIES.map((t) => [t, 0])) as Record<OrganizationTie, number>,
    links_ended: 0,
    notes_kept: 0,
    already_in_lookup: { people: 0, organizations: 0 },
  }

  // People first: an organization's decision depends on who stays.
  const people: CleanupDecision[] = []
  const staying = new Set<string>()
  for (const p of view.people) {
    if (!isStoredLive(p)) continue
    if (isInLookup(p)) {
      counts.already_in_lookup.people++
      continue
    }
    counts.people.stored++
    const emails = p.emails.map(normalizeEmail).filter(Boolean)
    const has = (set: Set<string>) => emails.some((e) => set.has(e))
    const ties: PersonTie[] = []
    if (has(sourceEmails)) ties.push("source")
    if (taskPersonIds.has(p.id) || has(taskEmails)) ties.push("task")
    if (has(twoWay)) ties.push("mail")
    if (has(projectEmails)) ties.push("project")
    if (p.consent?.email?.status === "granted") ties.push("consent")
    if (has(teamEmails) || emails.some((e) => e.endsWith("@434media.com"))) ties.push("team")
    if (!addedByMachine(p)) ties.push("hand")
    if (personNameKeys(p.name).some((k) => matchNames.has(k)) || (p.phones ?? []).some((x) => matchPhones.has(phoneKey(x)))) {
      ties.push("match")
    }
    if (atCurrent.has(p.id) || emails.some((e) => currentDomains.has(domainFromEmail(e)))) ties.push("customer")
    if (p.lifecycle_stage === "lead" || p.lifecycle_stage === "customer") ties.push("stage")
    const relationship = p.relationship === "personal" ? "personal" : "business"
    if (ties.length) {
      staying.add(p.id)
      counts.people.stay++
      for (const t of ties) counts.people_ties[t]++
      if (ties.length === 1 && ties[0] === "stage") counts.stage_only++
      people.push({ kind: "person", id: p.id, name: p.name, decision: "stay", ties, relationship })
    } else {
      counts.people.move++
      if (relationship === "personal") counts.people.move_personal++
      else counts.people.move_business++
      people.push({
        kind: "person",
        id: p.id,
        name: p.name,
        decision: "move",
        ties: [],
        reason: relationship === "personal" ? "personal" : "not-tied",
        relationship,
      })
    }
  }

  const linksByOrg = new Map<string, Affiliation[]>()
  for (const a of view.affiliations) {
    const list = linksByOrg.get(a.organization_id) ?? []
    list.push(a)
    linksByOrg.set(a.organization_id, list)
  }
  const stayingDomains = new Set<string>()
  for (const p of view.people) {
    if (!staying.has(p.id)) continue
    for (const e of p.emails) {
      const d = domainFromEmail(e)
      if (d) stayingDomains.add(d)
    }
  }

  const organizations: CleanupDecision[] = []
  for (const o of view.organizations) {
    if (!isStoredLive(o)) continue
    if (isInLookup(o)) {
      counts.already_in_lookup.organizations++
      continue
    }
    counts.organizations.stored++
    const links = linksByOrg.get(o.id) ?? []
    const stayingActive = links.filter((a) => a.active !== false && !a.read_only && staying.has(a.person_id))
    const domain = normalizeDomain(o.domain)
    const setUp = o.roles.length > 0 || !!o.capabilities?.trim() || !!o.rates?.trim()
    const named = (!!domain && namedDomains.has(domain)) || namedNames.has(organizationNameKey(o.name))
    const ties: OrganizationTie[] = []
    if (o.own) ties.push("own")
    if (setUp) ties.push("set_up")
    if (named) ties.push("named")
    if (domain && mailDomains.has(domain)) ties.push("mail")
    // A phone note: no domain, at most one person, not set up, not named. It moves even if that person stays.
    const phoneNote = !ties.length && !domain && links.length <= 1
    if (!phoneNote) {
      if (stayingActive.length) ties.push("linked")
      if (domain && stayingDomains.has(domain)) ties.push("domain")
    }
    if (ties.length) {
      counts.organizations.stay++
      for (const t of ties) counts.organization_ties[t]++
      organizations.push({ kind: "organization", id: o.id, name: o.name, decision: "stay", ties })
      continue
    }
    counts.organizations.move++
    const decision: CleanupDecision = {
      kind: "organization",
      id: o.id,
      name: o.name,
      decision: "move",
      ties: [],
      reason: phoneNote ? "phone-note" : "not-tied",
    }
    if (phoneNote) {
      counts.organizations.move_phone_note++
      if (stayingActive.length) {
        decision.end_links = stayingActive.map((a) => a.id)
        decision.note_people = Array.from(new Set(stayingActive.map((a) => a.person_id)))
        counts.links_ended += decision.end_links.length
        counts.notes_kept += decision.note_people.length
      }
    } else {
      counts.organizations.move_not_tied++
    }
    organizations.push(decision)
  }

  return { people, organizations, counts }
}

/** The one counts line the founder reads before Move (his change of 2026-12-15): what stays, what moves, and why. */
/** A count with its word, singular for one: `countOf(1, "person", "people")` is "1 person", and 0 or 2 take the plural. */
export function countOf(x: number, one: string, many: string): string {
  return `${x.toLocaleString("en-US")} ${x === 1 ? one : many}`
}

export function countsLine(c: CleanupCounts): string {
  const n = (x: number) => x.toLocaleString("en-US")
  const ties = PERSON_TIES.filter((t) => c.people_ties[t] > 0)
    .map((t) => `${t} ${n(c.people_ties[t])}`)
    .join(", ")
  const parts = [
    `People: ${countOf(c.people.stay, "stays", "stay")}, ${countOf(c.people.move, "moves", "move")} (${n(c.people.move_personal)} personal, ${n(c.people.move_business)} business, tied to nothing).`,
    ties ? `Kept by: ${ties}.` : "",
    `Organizations: ${countOf(c.organizations.stay, "stays", "stay")}, ${countOf(c.organizations.move, "moves", "move")} (${countOf(c.organizations.move_phone_note, "made from a phone note", "made from phone notes")}, ${n(c.organizations.move_not_tied)} tied to nothing).`,
    c.links_ended === 1
      ? "1 link to a phone-note company ends; that person keeps the text as a note."
      : c.links_ended
        ? `${n(c.links_ended)} links to phone-note companies end; those people keep the text as a note.`
        : "",
    c.stage_only === 1
      ? "Check first: 1 lead or client stays only because of their stage."
      : c.stage_only
        ? `Check first: ${n(c.stage_only)} leads or clients stay only because of their stage.`
        : "",
  ]
  return parts.filter(Boolean).join(" ")
}

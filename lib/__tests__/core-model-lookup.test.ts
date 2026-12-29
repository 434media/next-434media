/**
 * Offline. The Lookup and the company rule (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The Lookup"
 * and "The company comes from the person"), against the in-memory store. Every name and address here is invented.
 *   1. the mark: only a whole mark hides a record; a half-written one never does;
 *   2. the shared view filter: a marked record leaves every CRM view with its links and history, visibility still
 *      applies first, a waiting arrival from a marked person stays in the inbox unlinked and flagged, and a view with
 *      no marks is unchanged;
 *   3. getLookupView: only marked records, under the same visibility rules;
 *   4. every direct reader the plan lists checks the mark: arrivals, triage, edits, merges, Ask, next owner, intake,
 *      review, the company lookup, affiliations and the hand add;
 *   5. the outreach wall: no 1:1 send and no sequence step to a person in the Lookup, failing closed; suppression and
 *      consent are untouched by it;
 *   6. the sync's index includes marked records, so the phone never re-imports one, and the sync never clears a mark;
 *   7. the company rule: a business email domain, then a card the person supplied, else the founder is asked; never a
 *      free mail provider, never the phone's company or notes field;
 *   7b. a phone contact decided in the inbox: Personal goes to the Lookup, someone the CRM already had stays, Business
 *      promotes a held personal, and an undo then a new decision is about the same person, with no copy and no open link
 *      left on someone in the Lookup;
 *   8. move and restore: one mark, refused twice, links ended and reopened, every step logged;
 *   9. a record from an old list: its move saves a stored copy and marks it, the old row never written; the copy leaves the
 *      CRM, shows in the Lookup, walls outreach and restores with its company; the Clients tab's rows follow.
 *
 * Run: tsx --test lib/__tests__/core-model-lookup.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Activity, Organization, Person } from "../../types/core-model"
import type { ContactFormSubmission } from "../firestore-contact-forms"
import type { ClientRecord, Lead } from "../../types/crm-types"
import { adaptClient, adaptContactForm, adaptLead, type CoreBundle } from "../core-model/adapters"
import { clientRowsInLookup, OLD_LIST_ADDED_BY, oldOrganizationIds, saveOldOrganization, saveOldPerson } from "../core-model/old-records"
import { assembleCoreView, inboxOf, type CoreView } from "../core-model/assemble"
import { companyFromContact, companyNeeded } from "../core-model/company-rule"
import { consentFromSource } from "../core-model/consent"
import { candidatesFromInbox, lookupCompany, lookupGate, type CompanyLookupStore } from "../core-model/company-lookup"
import { editPersonRecord } from "../core-model/edit"
import { decisionSubjects, isInLookup, normalizeArchivedMark } from "../core-model/lookup-mark"
import { moveToLookup, restoreFromLookup, type LookupMoveInput } from "../core-model/lookup-move"
import {
  CoreRuleError,
  editPerson,
  ensureOrganization,
  ensurePerson,
  mergePeople,
  recordArrival,
  triageActivity,
  undoTriage,
} from "../core-model/service"
import { filterViewFor, lookupViewFor, type Viewer } from "../core-model/view-filter"
import { inboxItems } from "../core-model/waiting"
import { closeArrivalAfterSend } from "../agent/review-server"
import type { StoredApproval } from "../agent/review"
import { consentDecision, lookupWall, outreachConsentDecision } from "../outbound-gates"
import { runSync, type PeopleApi, type PendingArrival, type SyncState } from "../google-contacts/sync"
import type { GooglePerson } from "../google-contacts/mapping"
import { FakeLeadPath, MemoryStore } from "./helpers/core-memory-store"

const ROOT = join(__dirname, "..", "..")
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8")
const AT = "2026-12-15T15:00:00.000Z"
const MOVER = "mover@example.test"

const FOUNDER: Viewer = { role: "crm_super_admin", superAdmin: true, founder: true }
const STAFF: Viewer = { role: "crm_only", superAdmin: false, founder: false }

function bundleOf(store: MemoryStore): CoreBundle {
  return {
    people: [...store.people.values()],
    organizations: [...store.orgs.values()],
    affiliations: [...store.affs.values()],
    activities: [...store.activities.values()],
  }
}

/** The whole view as read.ts assembles it, before any filter. */
function wholeView(store: MemoryStore, adapted: CoreBundle[] = []): CoreView {
  return assembleCoreView(bundleOf(store), adapted, new Set(store.triage.keys()))
}

const crmView = (store: MemoryStore, viewer: Viewer, adapted: CoreBundle[] = []) => filterViewFor(wholeView(store, adapted), viewer)
const lookupView = (store: MemoryStore, viewer: Viewer, adapted: CoreBundle[] = []) => lookupViewFor(wholeView(store, adapted), viewer)

/** A business arrival recorded by hand: a Person, their company by email domain, the link and an inbox activity. */
async function arrival(store: MemoryStore, name: string, email: string) {
  return recordArrival(store, { type: "note", source: "web", occurred_at: AT, contact: { name, email }, summary: "Wrote in" }, [])
}

async function move(store: MemoryStore, over: Partial<LookupMoveInput> & Pick<LookupMoveInput, "kind" | "id">) {
  return moveToLookup(store, { reason: "not-tied", via: "cleanup", actor: MOVER, viewer: FOUNDER, run_id: "run-1", now: () => AT, ...over })
}

async function refused(p: Promise<unknown>, status: number, code?: string) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof CoreRuleError, String(err))
    assert.equal(err.status, status)
    if (code) assert.equal(err.code, code)
    return true
  })
}

const WHOLE_MARK = { at: AT, by: MOVER, reason: "personal", via: "cleanup", run_id: "run-1", before: { ended_links: [] } }

// ── 1. The mark ─────────────────────────────────────────────────────────────────────────────────────────────────

test("mark: a mark needs its time, who set it and a known reason; anything less never hides a record", () => {
  assert.equal(isInLookup({ archived: WHOLE_MARK }), true)
  for (const half of [{ ...WHOLE_MARK, by: "" }, { ...WHOLE_MARK, reason: "gone" }, { at: AT }, { by: MOVER, reason: "personal" }, true, "yes"]) {
    assert.equal(isInLookup({ archived: half }), false, JSON.stringify(half))
  }
  assert.equal(isInLookup({}), false)
  assert.equal(isInLookup(null), false)
  // A Firestore Timestamp reads as its time; an unknown way in reads as admin; a broken ended link is dropped.
  const mark = normalizeArchivedMark({
    ...WHOLE_MARK,
    at: { toDate: () => new Date(AT) },
    via: "somewhere",
    before: { ended_links: [{ id: "a1", person_id: "p1", organization_id: "o1", role: "works_at" }, { id: "" }], note_activity_id: "n1" },
  })
  assert.equal(mark?.at, AT)
  assert.equal(mark?.via, "admin")
  assert.deepEqual(mark?.before, { ended_links: [{ id: "a1", person_id: "p1", organization_id: "o1", role: "works_at" }], note_activity_id: "n1" })
})

test("mark: only setLookupMark writes it; no create, update, sync merge or edit can carry it", () => {
  const service = read("lib/core-model/service.ts")
  assert.match(service, /export type NewPerson = Omit<Person, [^>]*"archived">/)
  assert.match(service, /export type NewOrganization = Omit<Organization, [^>]*"archived">/)
  // The two Firestore writers run in a transaction on their own read, through the shared refusal.
  for (const f of ["lib/firestore-people.ts", "lib/firestore-organizations.ts"]) {
    const src = read(f)
    assert.match(src, /archived: normalizeArchivedMark\(raw\.archived\)/, `${f} reads the mark through the normalizer`)
    assert.match(src, /runTransaction[\s\S]*lookupMarkRefusal\(/, `${f} refuses on the transaction's read`)
  }
  assert.match(read("lib/core-model/firestore-store.ts"), /setLookupMark: writes\(/)
})

// ── 2. The view filter ──────────────────────────────────────────────────────────────────────────────────────────

test("filter: a Person in the Lookup leaves every CRM view with their links and history; their waiting arrival stays, unlinked and flagged", async () => {
  const store = new MemoryStore()
  const kept = await arrival(store, "Jordan Sample", "jordan@northwind-example.test")
  const gone = await arrival(store, "Riley Placeholder", "riley@southbay-example.test")
  // Some history of theirs that was already decided.
  const old = await store.createActivity({ type: "meeting", source: "manual", occurred_at: AT, contact: { name: "Riley Placeholder" }, person_id: gone.person.id, summary: "Met" })
  await store.recordTriage({ id: old.id, decision: "save", by: MOVER, at: AT })
  await move(store, { kind: "person", id: gone.person.id })

  for (const viewer of [STAFF, FOUNDER]) {
    const v = crmView(store, viewer)
    assert.deepEqual(v.people.map((p) => p.id), [kept.person.id])
    assert.equal(v.affiliations.some((a) => a.person_id === gone.person.id), false, "their links go with them")
    assert.equal(v.activities.some((a) => a.person_id === gone.person.id), false, "nothing stays linked to them")
    assert.equal(v.activities.some((a) => a.id === old.id), false, "their decided history goes with them")
    // Their arrival, still undecided, is never hidden: it stays in the inbox, unlinked and flagged.
    const waiting = v.activities.find((a) => a.id === gone.activity.id) as Activity
    assert.equal(waiting.person_id, undefined)
    assert.equal(waiting.in_lookup, true)
    const item = inboxItems(v).find((i) => i.activity.id === gone.activity.id)
    assert.equal(item?.person, undefined)
    // Their company stays in the CRM: only the person moved.
    assert.ok(v.organizations.some((o) => o.id === gone.organization?.id))
  }
  // The stored records are untouched: the claim still finds them.
  assert.equal((await store.findPersonByEmail("riley@southbay-example.test"))?.id, gone.person.id)
})

test("filter: an Organization in the Lookup leaves the CRM; a CRM person's activity keeps its place, unlinked from it", async () => {
  const store = new MemoryStore()
  const a = await arrival(store, "Casey Example", "casey@made-up-co.test")
  const org = a.organization as Organization
  await move(store, { kind: "organization", id: org.id, reason: "phone-note" })
  const v = crmView(store, STAFF)
  assert.equal(v.organizations.some((o) => o.id === org.id), false)
  assert.equal(v.affiliations.some((x) => x.organization_id === org.id), false)
  assert.deepEqual(v.people.map((p) => p.id), [a.person.id], "the person stays")
  const act = v.activities.find((x) => x.id === a.activity.id) as Activity
  assert.equal(act.person_id, a.person.id)
  assert.equal(act.organization_id, undefined)
  // The move's own log line is the Organization's alone: it went with it.
  assert.equal(v.activities.some((x) => x.type === "record_edit"), false)
})

test("filter: visibility first; a personal contact in the Lookup is the founder's alone, in the Lookup as in the CRM", async () => {
  const store = new MemoryStore()
  const { person: friend } = await ensurePerson(store, {
    contact: { name: "Quinn Friend", email: "quinn@example.test" },
    source: "google_contacts",
    at: AT,
    relationship: "personal",
    allowPrivate: true,
  })
  await move(store, { kind: "person", id: friend.id, reason: "personal" })
  assert.equal(lookupView(store, STAFF).people.length, 0)
  assert.equal(lookupView(store, STAFF).activities.length, 0, "not even the move's log line")
  assert.deepEqual(lookupView(store, FOUNDER).people.map((p) => p.id), [friend.id])
  assert.equal(crmView(store, FOUNDER).people.length, 0)
  // Staff can neither move nor restore what they cannot see, and are told nothing about it.
  await refused(restoreFromLookup(store, { kind: "person", id: friend.id, actor: "staff@example.test", viewer: STAFF, via: "admin" }), 404, "not_found")
})

test("filter: a view with no marks, or only half-written ones, is unchanged by the Lookup", async () => {
  const store = new MemoryStore()
  await arrival(store, "Jordan Sample", "jordan@northwind-example.test")
  const b = await arrival(store, "Riley Placeholder", "riley@southbay-example.test")
  const before = crmView(store, STAFF)
  // A half-written mark (no reason) hides nothing.
  store.people.set(b.person.id, { ...store.people.get(b.person.id), archived: { at: AT, by: MOVER } } as unknown as Person)
  const after = crmView(store, STAFF)
  assert.deepEqual(after.people.map((p) => p.id), before.people.map((p) => p.id))
  assert.deepEqual(after.affiliations, before.affiliations)
  assert.deepEqual(after.activities, before.activities)
  assert.equal(after.activities.some((a) => a.in_lookup), false)
})

// ── 3. getLookupView ────────────────────────────────────────────────────────────────────────────────────────────

test("getLookupView: only the marked records, their links and their history; read.ts serves it beside the CRM's filter", async () => {
  const store = new MemoryStore()
  const kept = await arrival(store, "Jordan Sample", "jordan@northwind-example.test")
  const gone = await arrival(store, "Riley Placeholder", "riley@southbay-example.test")
  await move(store, { kind: "person", id: gone.person.id })
  const l = lookupView(store, FOUNDER)
  assert.deepEqual(l.people.map((p) => p.id), [gone.person.id])
  assert.equal(l.organizations.length, 0, "their company is not in the Lookup")
  assert.deepEqual(l.affiliations.map((a) => a.person_id), [gone.person.id], "a link that touches them, for the restore screen")
  assert.ok(l.activities.some((a) => a.type === "record_edit" && a.person_id === gone.person.id), "the move is on their history")
  assert.equal(l.activities.some((a) => a.person_id === kept.person.id), false)

  const src = read("lib/core-model/read.ts")
  assert.match(src, /export async function getLookupView\(viewer: Viewer\)[\s\S]*?lookupViewFor\(await getCoreView\(\), viewer\)/)
  assert.match(src, /export async function getVisibleCoreView[\s\S]*?filterViewFor\(await getCoreView\(\), viewer\)/)
})

// ── 4. Direct readers ───────────────────────────────────────────────────────────────────────────────────────────

test("readers: an arrival, a save or promote, an edit or a merge never brings a Lookup person back; dismiss still works", async () => {
  const store = new MemoryStore()
  const gone = await arrival(store, "Riley Placeholder", "riley@southbay-example.test")
  const other = await arrival(store, "Jordan Sample", "jordan@northwind-example.test")
  await move(store, { kind: "person", id: gone.person.id })
  const writes = store.writes

  await refused(ensurePerson(store, { contact: { email: "riley@southbay-example.test" }, source: "web", at: AT }), 409, "in_lookup")
  await refused(arrival(store, "Riley Placeholder", "riley@southbay-example.test"), 409, "in_lookup")
  const waiting = crmView(store, FOUNDER).activities.find((a) => a.id === gone.activity.id) as Activity
  for (const decision of ["save", "promote"] as const) {
    await refused(triageActivity(store, new FakeLeadPath(), { activity: waiting, decision, actor: MOVER, founder: true }, []), 409, "in_lookup")
  }
  await refused(editPerson(store, gone.person.id, { title: "Lead" }, { founder: true, byPerson: true }), 404, "in_lookup")
  await refused(mergePeople(store, other.person.id, gone.person.id, MOVER, true), 404, "in_lookup")
  // Ask's stage change edits through the filtered view, where they are not.
  await refused(
    editPersonRecord(store, crmView(store, FOUNDER), gone.person.id, { lifecycle_stage: "lead" }, { viewer: FOUNDER, actor: MOVER, cohorts: [] }),
    404,
  )
  assert.equal(store.writes, writes, "nothing was written by any of them")
  assert.ok(isInLookup(store.people.get(gone.person.id)))

  // Dismissing the waiting arrival is allowed: it decides the arrival, not the person.
  const out = await triageActivity(store, new FakeLeadPath(), { activity: waiting, decision: "dismiss", actor: MOVER, founder: true }, [])
  assert.equal(out.decision, "dismiss")
  assert.ok(isInLookup(store.people.get(gone.person.id)), "still in the Lookup")
})

test("readers: the phone sync alone may match a Lookup person by email, and the mark stays", async () => {
  const store = new MemoryStore()
  const gone = await arrival(store, "Riley Placeholder", "riley@southbay-example.test")
  await move(store, { kind: "person", id: gone.person.id })
  const out = await ensurePerson(store, { contact: { email: "riley@southbay-example.test" }, source: "google_contacts", at: AT, allowLookup: true })
  assert.equal(out.person.id, gone.person.id)
  assert.equal(out.created, false)
  assert.ok(isInLookup(store.people.get(gone.person.id)))
})

test("readers: a company in the Lookup is never linked to a new arrival, nor folded into a lead's company by name", async () => {
  const store = new MemoryStore()
  const first = await arrival(store, "Casey Example", "casey@made-up-co.test")
  await move(store, { kind: "organization", id: (first.organization as Organization).id, reason: "not-tied" })
  assert.equal(await ensureOrganization(store, { email: "drew@made-up-co.test" }, []), null)
  const next = await arrival(store, "Drew Example", "drew@made-up-co.test")
  assert.equal(next.organization, null, "left without a company rather than linked to one nobody restored")
  assert.equal(store.orgs.size, 1, "and no copy is made: the domain stays claimed")

  // A stored company in the Lookup with no domain never swallows a lead's company that only shares its name.
  const named = await store.createOrganization({ name: "Harbor Light", roles: [], visibility: "business", legacy_refs: [] })
  await move(store, { kind: "organization", id: named.id, reason: "phone-note" })
  const leadOrg = { id: "lead-org-1", name: "Harbor Light", roles: ["prospect"], visibility: "business", legacy_refs: [], read_only: true, created_at: AT, updated_at: AT } as Organization
  const v = crmView(store, STAFF, [{ people: [], organizations: [leadOrg], affiliations: [], activities: [] }])
  assert.ok(v.organizations.some((o) => o.id === "lead-org-1"), "the lead's company is still in the CRM")
})

test("readers: Ask, next owner, intake, review, affiliations and the hand add each check the mark", async () => {
  // Ask: a stage target in the Lookup is no target.
  assert.match(read("lib/ask/server.ts"), /async stageTarget[\s\S]*?if \(!p \|\| !canSee\(p, viewer\) \|\| isInLookup\(p\)\) return null/)
  // Next owner: no task hands work to a person in the Lookup.
  assert.match(read("lib/next-owner-server.ts"), /linkedPersonPrivate[\s\S]*?if \(isInLookup\(person\)\) throw new NextOwnerRefused/)
  // Intake: a decision about a person or company still holds after they move (decisionSubjects).
  assert.match(read("lib/agent/intake-server.ts"), /decisionSubjects\(person, org\)\.map\(\(s\) => listDecisions\(s\.kind, s\.id\)\)/)
  const marked = { id: "p1", archived: WHOLE_MARK }
  assert.deepEqual(decisionSubjects(marked, { id: "o1" }), [
    { kind: "person", id: "p1", in_lookup: true },
    { kind: "organization", id: "o1", in_lookup: false },
  ])
  assert.deepEqual(decisionSubjects(null, null), [])
  // Affiliations: linking a Lookup record is refused; the hand add points at the Lookup instead of naming the person.
  assert.match(read("app/api/admin/core/affiliations/route.ts"), /if \(isInLookup\(person\) \|\| isInLookup\(org\)\)[\s\S]*?status: 409/)
  assert.match(read("app/api/admin/core/people/route.ts"), /if \(isInLookup\(existing\)\)[\s\S]*?in_lookup: true/)

  // Review: after a reply is sent, a waiting arrival from a Lookup person stays for a person to decide.
  const store = new MemoryStore()
  const gone = await arrival(store, "Riley Placeholder", "riley@southbay-example.test")
  await move(store, { kind: "person", id: gone.person.id })
  const form = adaptContactForm(
    { id: "form-9", firstName: "Riley", lastName: "Placeholder", company: "", email: "riley@southbay-example.test", message: "Hello again", source: "434Media", created_at: AT } as ContactFormSubmission,
    false,
  )
  const waiting = crmView(store, FOUNDER, [form]).activities.find((a) => a.id === "contact_forms:form-9") as Activity
  assert.equal(waiting.in_lookup, true, "a form from a Lookup person waits unlinked and flagged")
  let triaged = 0
  const out = await closeArrivalAfterSend({ arrival: { formId: "form-9" } } as unknown as Pick<StoredApproval, "arrival">, {
    activity: async (id) => (id === waiting.id ? waiting : null),
    triage: async () => {
      triaged++
    },
  })
  assert.equal(out.closed, false)
  assert.equal(triaged, 0)
})

test("company lookup: never spends a credit on a Lookup person's arrival or a Lookup company's domain", async () => {
  assert.deepEqual(lookupGate({ email: "drew@made-up-co.test", in_lookup: true }), { reason: "in_lookup", domain: "" })
  assert.deepEqual(lookupGate({ email: "drew@made-up-co.test" }), { domain: "made-up-co.test" })

  const store = new MemoryStore()
  const gone = await arrival(store, "Riley Placeholder", "riley@southbay-example.test")
  await move(store, { kind: "person", id: gone.person.id })
  const whole = wholeView(store)
  const [candidate] = candidatesFromInbox(inboxItems(whole).filter((i) => i.activity.id === gone.activity.id))
  assert.equal(candidate.in_lookup, true, "the sweep reads the whole view, so the person's own mark is checked")

  const org = { id: "o9", name: "made-up-co.test", domain: "made-up-co.test", roles: [], visibility: "business", legacy_refs: [], archived: WHOLE_MARK, created_at: AT, updated_at: AT } as unknown as Organization
  const calls: string[] = []
  const lookupStore: CompanyLookupStore = {
    findOrganizationByDomain: async () => org,
    createOrganization: async () => {
      calls.push("create")
      return org
    },
    updateOrganization: async () => {
      calls.push("update")
      return org
    },
    reserve: async () => {
      calls.push("reserve")
      return "ok"
    },
    log: async () => {
      calls.push("log")
    },
  }
  const out = await lookupCompany(
    {
      store: lookupStore,
      enrich: async () => {
        calls.push("enrich")
        return null
      },
      cohorts: [],
      now: () => AT,
      dailyCap: 10,
    },
    { email: "drew@made-up-co.test" },
    "test",
  )
  assert.deepEqual(out, { domain: "made-up-co.test", status: "skipped", reason: "lookup_organization" })
  assert.deepEqual(calls, [])
})

// ── 5. The outreach wall ────────────────────────────────────────────────────────────────────────────────────────

test("outreach wall: a Lookup person is refused, an unreadable answer holds, anyone else passes", async () => {
  const reader = (p: unknown) => ({ personByEmail: async () => p as { archived?: unknown } | null })
  assert.deepEqual(await lookupWall("riley@southbay-example.test", reader({ id: "p1", archived: WHOLE_MARK })), {
    kind: "refuse",
    code: "in_lookup",
    why: "this person is in the Lookup; restore them to the CRM before writing to them",
  })
  assert.deepEqual(await lookupWall("pat@home-example.test", reader({ id: "p4", relationship: "personal" })), {
    kind: "refuse",
    code: "personal_contact",
    why: "this address is kept out of outreach; ask the founder",
  })
  assert.deepEqual(await lookupWall("jordan@northwind-example.test", reader({ id: "p2", relationship: "business" })), { kind: "send" })
  assert.deepEqual(await lookupWall("jordan@northwind-example.test", reader({ id: "p2" })), { kind: "send" })
  assert.deepEqual(await lookupWall("new@example.test", reader(null)), { kind: "send" })
  assert.deepEqual(await lookupWall("half@example.test", reader({ id: "p3", archived: { at: AT } })), { kind: "send" })
  const held = await lookupWall("x@example.test", {
    personByEmail: async () => {
      throw new Error("unavailable")
    },
  })
  assert.equal(held.kind, "hold")
  assert.equal(held.kind === "hold" && held.code, "lookup_unreadable")
})

test("outreach wall: checked before every 1:1 send, at enrolment and before every sequence step, with no override", () => {
  const send = read("app/api/admin/leads/[id]/send-outreach/route.ts")
  const wall = send.indexOf("await lookupWall(lead.email)")
  assert.ok(wall > 0, "the 1:1 send checks the wall")
  assert.ok(wall < send.indexOf("outreachConsentDecision(lead.email"), "before consent")
  assert.ok(wall < send.indexOf("getResend().emails.send("), "before the send")
  assert.doesNotMatch(send.slice(wall, send.indexOf("// Consent + deliverability gate")), /override/i, "no override reaches the wall")

  const enrol = read("app/api/admin/leads/[id]/sequence/route.ts")
  const enrolWall = enrol.indexOf("await lookupWall(lead.email)")
  assert.ok(enrolWall > enrol.indexOf('if (action === "enroll")'), "enrolment checks the wall")
  assert.ok(enrolWall < enrol.indexOf("await runSequenceStep(enrolled)"), "before step 1 is sent")

  const seq = read("lib/outreach-sequence.ts")
  const run = seq.slice(seq.indexOf("export async function runSequenceStep"))
  const stepWall = run.indexOf("await lookupWall(lead.email, wall)")
  assert.ok(stepWall > run.indexOf("jurisdictionStop(lead)"))
  assert.ok(stepWall < run.indexOf("await consentDecision(lead.email"), "before consent and before the send")
  assert.match(run, /if \(lookup\.kind === "refuse"\) return stopSequence\(lead, seq, lookup\.code\)/)
  assert.match(run, /skipReason: "lookup_unreadable"/)
})

test("outreach wall: suppression and consent are untouched; the wall is checked as well as them, never instead", async () => {
  // A suppressed or hard-bounced address is refused exactly as before, whatever the wall says.
  const consentRead = { suppressionReason: async () => "resend-bounce", mailchimp: async () => ({ statuses: [] }) }
  assert.deepEqual(await outreachConsentDecision("jordan@northwind-example.test", consentRead, true), {
    kind: "refuse",
    code: "hard_bounce",
    canOverride: false,
    why: "suppressed: resend-bounce",
  })
  const optedOut = { suppressionReason: async () => "unsubscribed", mailchimp: async () => ({ statuses: [] }) }
  assert.equal((await outreachConsentDecision("jordan@northwind-example.test", optedOut, false)).kind, "refuse")
  assert.deepEqual(await consentDecision("jordan@northwind-example.test", { isSuppressed: async () => true, mailchimp: async () => ({ statuses: [] }) }), {
    kind: "stop",
    reason: "opted_out",
  })
  assert.deepEqual(await lookupWall("jordan@northwind-example.test", { personByEmail: async () => ({}) }), { kind: "send" })
  // Every send path keeps its consent check after the wall.
  assert.match(read("app/api/admin/leads/[id]/send-outreach/route.ts"), /lookupWall[\s\S]*outreachConsentDecision\(lead\.email, outreachConsentReaders, overrideOptOut\)/)
  assert.match(read("lib/outreach-sequence.ts"), /lookupWall[\s\S]*consentDecision\(lead\.email, consentReaders\)/)
})

// ── 6. The sync's index ─────────────────────────────────────────────────────────────────────────────────────────

const BUSINESS_GROUP = "contactGroups/biz1"

function contact(id: string, over: Partial<GooglePerson> = {}, updateTime = "2026-12-15T09:00:00Z"): GooglePerson {
  return {
    resourceName: `people/c${id}`,
    etag: `etag-${id}-${updateTime}`,
    metadata: { sources: [{ type: "CONTACT", id, etag: `src-${id}`, updateTime }] },
    names: [{ givenName: `Given${id}`, familyName: "Example" }],
    ...over,
  }
}

const labeledBusiness = { memberships: [{ contactGroupMembership: { contactGroupResourceName: BUSINESS_GROUP } }] }

class Api implements PeopleApi {
  pages: Array<{ connections: GooglePerson[]; nextPageToken?: string; nextSyncToken?: string }> = []
  syncPages: Array<{ connections: GooglePerson[]; nextPageToken?: string; nextSyncToken?: string }> = []
  async list(opts: { pageToken?: string; syncToken?: string }) {
    return opts.syncToken ? (this.syncPages.shift() ?? { connections: [], nextSyncToken: opts.syncToken }) : (this.pages.shift() ?? { connections: [], nextSyncToken: "sync-1" })
  }
  async listGroups() {
    return [{ resourceName: BUSINESS_GROUP, name: "Business", groupType: "USER_CONTACT_GROUP" }]
  }
}

function syncHarness(store = new MemoryStore()) {
  const api = new Api()
  const pending = new Map<string, PendingArrival>()
  let state: SyncState = { phase: "import" }
  let clock = Date.parse("2026-12-15T12:00:00Z")
  const deps = {
    api,
    store,
    pending: {
      get: async (rn: string) => pending.get(rn) ?? null,
      put: async (a: PendingArrival) => void pending.set(a.resource_name, a),
      remove: async (rn: string) => void pending.delete(rn),
    },
    state: { read: async () => ({ ...state }), write: async (s: SyncState) => void (state = { ...s }) },
    log: { record: async () => {} },
    people: {
      byResourceName: async (rn: string) => [...store.people.values()].find((p) => p.google?.resource_name === rn) ?? null,
      // As lib/google-contacts/server.ts: every stored Person but the merged-away, the Lookup's included.
      all: async () => [...store.people.values()].filter((p) => !p.merged_into),
      linked: async () => [...store.people.values()].filter((p) => p.google),
      knownBusinessEmails: async () => new Set<string>(),
    },
    cohorts: [] as never[],
    now: () => new Date((clock += 1000)).toISOString(),
    nowMs: () => clock,
  }
  return { api, store, pending, deps }
}

test("sync: a phone contact whose email is a Lookup person's is linked to them, never imported again, and stays in the Lookup", async () => {
  const h = syncHarness()
  const gone = await arrival(h.store, "Riley Placeholder", "riley@southbay-example.test")
  await move(h.store, { kind: "person", id: gone.person.id, reason: "personal" })
  const peopleBefore = h.store.people.size
  h.api.pages = [{ connections: [contact("500", { emailAddresses: [{ value: "Riley@SouthBay-Example.test" }], ...labeledBusiness })], nextSyncToken: "sync-1" }]
  const r = await runSync(h.deps)
  assert.equal(r.imported, 0)
  assert.equal(r.linked, 1)
  assert.equal(h.store.people.size, peopleBefore, "no second Person")
  const after = h.store.people.get(gone.person.id) as Person
  assert.equal(after.google?.resource_name, "people/c500")
  assert.ok(isInLookup(after), "the mark stays")
  assert.equal(h.pending.size, 0, "nothing waits in the inbox for it either")
  // The live index is every stored Person but the merged-away: the Lookup's included.
  assert.match(read("lib/google-contacts/server.ts"), /all: async \(\) => \(await listPeople\(\)\)\.filter\(\(p\) => !p\.merged_into\)/)
})

test("sync: a change on the phone updates a linked Lookup person in place; the mark stays and no company is made", async () => {
  const h = syncHarness()
  h.api.pages = [{ connections: [contact("600", { emailAddresses: [{ value: "x@gmail.com" }], phoneNumbers: [{ value: "210-555-0170" }], ...labeledBusiness })], nextSyncToken: "sync-1" }]
  await runSync(h.deps)
  const person = [...h.store.people.values()].find((p) => p.google?.resource_name === "people/c600") as Person
  await move(h.store, { kind: "person", id: person.id, reason: "not-tied" })
  const orgsBefore = h.store.orgs.size
  h.api.syncPages = [
    {
      connections: [
        contact(
          "600",
          {
            emailAddresses: [{ value: "x@gmail.com" }],
            phoneNumbers: [{ value: "210-555-0171" }],
            organizations: [{ name: "Example Board Treasurer", title: "Treasurer" }],
            ...labeledBusiness,
          },
          "2026-12-15T13:00:00Z",
        ),
      ],
      nextSyncToken: "sync-2",
    },
  ]
  const r = await runSync(h.deps)
  assert.equal(r.updated, 1)
  const after = h.store.people.get(person.id) as Person
  assert.deepEqual(after.phones, ["210-555-0171"])
  assert.equal(after.title, "Treasurer")
  assert.ok(isInLookup(after), "the sync never clears the mark")
  assert.equal(h.store.orgs.size, orgsBefore, "the phone's company field makes no Organization")
  assert.equal([...h.store.affs.values()].some((a) => a.person_id === person.id && a.active !== false), false)
})

// ── 7. The company rule ─────────────────────────────────────────────────────────────────────────────────────────

test("company rule: a business email domain first, never a free mail provider", () => {
  assert.deepEqual(companyFromContact({ emails: ["Sam@Made-Up-Co.test"] }), { from: "email_domain", domain: "made-up-co.test" })
  assert.deepEqual(companyFromContact({ emails: ["x@gmail.com", "speaker@mail.com", "sam@made-up-co.test"] }), { from: "email_domain", domain: "made-up-co.test" })
  assert.deepEqual(companyFromContact({ emails: ["x@gmail.com", undefined, ""] }), { from: "ask_founder" })
})

test("company rule: then a card the person supplied; a card's free-mail website never counts", () => {
  assert.deepEqual(companyFromContact({ emails: ["x@gmail.com"], card: { via: "email_signature", company: "Made Up Co", website: "https://www.made-up-co.test/about" } }), {
    from: "supplied_card",
    domain: "made-up-co.test",
    name: "Made Up Co",
  })
  assert.deepEqual(companyFromContact({ emails: ["x@gmail.com"], card: { via: "contact_card", company: "Made Up Co" } }), { from: "supplied_card", name: "Made Up Co" })
  assert.deepEqual(companyFromContact({ emails: ["x@gmail.com"], card: { via: "contact_card", website: "gmail.com" } }), { from: "ask_founder" })
  // The email domain still wins over a card.
  assert.deepEqual(companyFromContact({ emails: ["sam@made-up-co.test"], card: { via: "contact_card", company: "Other Co" } }), { from: "email_domain", domain: "made-up-co.test" })
})

test("company rule: the phone's company or notes field never makes a company; the founder is asked instead", async () => {
  const store = new MemoryStore()
  // His notes in the company field, on a business contact with a free mail address.
  const r = await recordArrival(
    store,
    {
      type: "google_contact",
      source: "google_contacts",
      occurred_at: AT,
      contact: { name: "Sam Sample", email: "x@gmail.com", company: "Made Up Co Co Founder", title: "Co Founder" },
      summary: "From the phone",
      relationship: "business",
      allowPrivate: true,
    },
    [],
  )
  assert.equal(r.organization, null)
  assert.deepEqual(r.company, { from: "ask_founder" })
  assert.equal(store.orgs.size, 0)
  assert.equal(companyNeeded(r.person, 0), true, "flagged for his choice")
  assert.equal(companyNeeded({ ...r.person, relationship: "personal" }, 0), false)
  assert.equal(companyNeeded(r.person, 1), false, "clears itself once a company is linked")
  assert.equal(companyNeeded({ ...r.person, source: "web" }, 0), false, "only the phone's contacts")

  // A business domain makes the company, named for its domain, whatever the phone's field said.
  const d = await recordArrival(
    store,
    {
      type: "google_contact",
      source: "google_contacts",
      occurred_at: AT,
      contact: { name: "Robin Sample", email: "robin@made-up-co.test", company: "Treasurer, school board" },
      summary: "From the phone",
      relationship: "business",
      allowPrivate: true,
    },
    [],
  )
  assert.equal(d.organization?.domain, "made-up-co.test")
  assert.equal(d.organization?.name, "made-up-co.test")
  assert.deepEqual(d.company, { from: "email_domain", domain: "made-up-co.test" })

  // A card the person supplied, when there is no business email.
  const c = await recordArrival(
    store,
    {
      type: "google_contact",
      source: "google_contacts",
      occurred_at: AT,
      contact: { name: "Avery Placeholder", email: "speaker@mail.com", company: "Notes about this contact" },
      summary: "From the phone",
      relationship: "business",
      allowPrivate: true,
      card: { via: "email_signature", company: "Second Example Co", website: "second-example.test" },
    },
    [],
  )
  assert.equal(c.organization?.domain, "second-example.test")
  assert.equal(c.organization?.name, "Second Example Co")

  // A personal contact gets none at all.
  const p = await recordArrival(
    store,
    {
      type: "google_contact",
      source: "google_contacts",
      occurred_at: AT,
      contact: { name: "Kai Friend", email: "kai@made-up-co.test", company: "Made Up Co" },
      summary: "From the phone",
      relationship: "personal",
      allowPrivate: true,
    },
    [],
  )
  assert.equal(p.organization, null)
  assert.equal(p.company, undefined)
  assert.equal([...store.affs.values()].some((a) => a.person_id === p.person.id), false)
})

test("company rule: arrivals that do not come from the phone keep today's rules", async () => {
  const store = new MemoryStore()
  const r = await recordArrival(
    store,
    { type: "note", source: "web", occurred_at: AT, contact: { name: "Morgan Placeholder", email: "x@gmail.com", company: "Third Example", website: "third-example.test" }, summary: "Wrote in" },
    [],
  )
  assert.equal(r.organization?.domain, "third-example.test", "a form's website still names its company")
  assert.equal(r.company, undefined)
})

// ── 7b. A contact from the phone, decided in the inbox (TSK-117 PR C) ───────────────────────────────────────────

const OWNER = "owner@example.com"

/** A contact waiting in the inbox, as lib/google-contacts/server.ts shows it: nothing about it is stored yet. */
function waitingContact(contact: Activity["contact"], relationship: "personal" | "business" = "personal"): Activity {
  return {
    id: `gc:${contact.name}`,
    type: "google_contact",
    source: "google_contacts",
    occurred_at: AT,
    contact,
    summary: "Added on the phone",
    relationship,
    visibility: relationship === "personal" ? "private" : "business",
    read_only: true,
    triaged: false,
    created_at: AT,
  }
}

function intake(store = new MemoryStore()) {
  const leads = new FakeLeadPath()
  const discarded: string[] = []
  const pending = { async discard(id: string) { discarded.push(id) }, async link(p: Person) { return p } }
  const decide = (activity: Activity, decision: "save" | "promote" | "dismiss", relationship?: "personal" | "business") =>
    triageActivity(store, leads, { activity, decision, actor: OWNER, founder: true, relationship }, [], pending)
  /** Undo, then the arrival as the inbox shows it next: stored, and waiting for a decision again. */
  const undo = async (activityId: string) => {
    await undoTriage(store, leads, { activityId, actor: OWNER, founder: true })
    return store.activities.get(activityId) as Activity
  }
  const activeLinks = (id: string) => [...store.affs.values()].filter((a) => a.person_id === id && a.active !== false)
  return { store, leads, discarded, decide, undo, activeLinks }
}

test("phone intake: Personal keeps a new contact in the Lookup, private, with no company; out of the inbox and the CRM", async () => {
  const h = intake()
  const r = await h.decide(waitingContact({ name: "Kai Friend", email: "kai@made-up-co.test", company: "Made Up Co" }), "save", "personal")
  assert.equal(r.inLookup, true)
  const kai = h.store.people.get(r.person!.id)!
  assert.equal(kai.archived?.reason, "personal")
  assert.equal(kai.archived?.by, OWNER)
  assert.deepEqual([kai.relationship, kai.visibility], ["personal", "private"])
  assert.equal(h.store.orgs.size, 0, "a personal contact makes no company")
  assert.deepEqual(h.discarded, ["gc:Kai Friend"])
  assert.equal(h.store.triage.has(r.activityId!), true)
})

test("phone intake: Personal on someone the CRM already has leaves them where they are, unchanged", async () => {
  const h = intake()
  const known = await h.store.createPerson({ name: "Ada Sample", emails: ["ada@made-up-co.test"], phones: [], lifecycle_stage: "customer", roles: [], source: "web", consent: consentFromSource("web", AT), relationship: "business", visibility: "business", legacy_refs: [] })
  const r = await h.decide(waitingContact({ name: "Ada", email: "ada@made-up-co.test" }), "save", "personal")
  assert.equal(r.person!.id, known.id)
  assert.equal(r.inLookup, false)
  const after = h.store.people.get(known.id)!
  assert.equal(after.archived, undefined)
  assert.deepEqual([after.relationship, after.visibility, after.lifecycle_stage], ["business", "business", "customer"])
})

test("phone intake: Business takes the company from the work email; with none, he is asked, and his phone note makes nothing", async () => {
  const h = intake()
  const work = await h.decide(waitingContact({ name: "Robin Sample", email: "robin@made-up-co.test", company: "Treasurer, school board" }), "save", "business")
  assert.deepEqual(work.company, { from: "email_domain", domain: "made-up-co.test" })
  assert.equal(h.activeLinks(work.person!.id).length, 1)
  assert.equal(work.inLookup, false)

  const ask = await h.decide(waitingContact({ name: "Sam Sample", phone: "210-555-0100", company: "Made Up Co Co Founder" }), "save", "business")
  assert.deepEqual(ask.company, { from: "ask_founder" })
  assert.equal(companyNeeded(ask.person!, h.activeLinks(ask.person!.id).length), true)
  assert.equal(h.store.orgs.size, 1, "only the company from the work email")
  const route = read("app/api/admin/core/inbox/[activityId]/triage/route.ts")
  assert.match(route, /result\.company\?\.from === "ask_founder" && companyNeeded\(saved, links\)/)
})

test("phone intake: Business on someone held as personal makes them business and applies the company rule", async () => {
  const h = intake()
  const held = await h.store.createPerson({ name: "Lee Sample", emails: ["lee@made-up-co.test"], phones: [], lifecycle_stage: "contact", roles: [], source: "google_contacts", consent: consentFromSource("google_contacts", AT), relationship: "personal", visibility: "private", legacy_refs: [] })
  const r = await h.decide(waitingContact({ name: "Lee", email: "lee@made-up-co.test" }), "save", "business")
  assert.equal(r.person!.id, held.id)
  const after = h.store.people.get(held.id)!
  assert.deepEqual([after.relationship, after.visibility], ["business", "business"])
  assert.deepEqual(r.company, { from: "email_domain", domain: "made-up-co.test" })
  assert.equal(h.activeLinks(held.id).length, 1)
})

test("phone intake: undo and decide again is about the same person, with no copy, even with no email", async () => {
  const h = intake()
  const first = await h.decide(waitingContact({ name: "Noor Sample", phone: "210-555-0101" }), "save", "personal")
  const again = await h.undo(first.activityId!)
  assert.equal(h.store.people.get(first.person!.id)!.archived, undefined, "the undo takes them out of the Lookup")
  const second = await h.decide(again, "save", "business")
  assert.equal(second.person!.id, first.person!.id)
  assert.equal(h.store.people.size, 1)
  assert.deepEqual([second.person!.relationship, second.person!.visibility], ["business", "business"])
  assert.deepEqual(second.company, { from: "ask_founder" })
  // Dismissed instead: they are kept, out of the CRM.
  const third = await h.decide(await h.undo(second.activityId!), "dismiss")
  assert.equal(third.inLookup, true)
  assert.equal(h.store.people.get(first.person!.id)!.archived?.reason, "marked")
  assert.equal(h.store.people.size, 1)
})

test("phone intake: Business, Undo, Personal ends the company link; the next undo reopens it, and no second link is made", async () => {
  const h = intake()
  const business = await h.decide(waitingContact({ name: "Robin Sample", email: "robin@made-up-co.test", title: "Producer" }), "save", "business")
  const id = business.person!.id
  const [link] = h.activeLinks(id)
  const personal = await h.decide(await h.undo(business.activityId!), "save", "personal")
  assert.equal(personal.inLookup, true)
  assert.deepEqual(h.activeLinks(id), [], "nobody in the Lookup keeps an open company link")
  assert.deepEqual(h.store.people.get(id)!.archived?.before.ended_links, [
    { id: link.id, person_id: id, organization_id: link.organization_id, role: "works_at", title: "Producer" },
  ])
  const back = await h.undo(personal.activityId!)
  assert.deepEqual(h.activeLinks(id).map((a) => a.id), [link.id])
  await h.decide(back, "save", "business")
  assert.equal(h.store.affs.size, 1)
  assert.equal(h.activeLinks(id).length, 1)
  assert.equal(h.store.people.size, 1)
})

test("phone intake: a restore from the Lookup reopens the company link Personal ended", async () => {
  const h = intake()
  const business = await h.decide(waitingContact({ name: "Robin Sample", email: "robin@made-up-co.test" }), "save", "business")
  const id = business.person!.id
  await h.decide(await h.undo(business.activityId!), "save", "personal")
  await restoreFromLookup(h.store, { kind: "person", id, actor: OWNER, viewer: FOUNDER, via: "admin" })
  assert.equal(h.activeLinks(id).length, 1)
})

test("phone intake: someone the arrival did not make is never put in the Lookup by a later decision", async () => {
  const h = intake()
  const known = await h.store.createPerson({ name: "Ada Sample", emails: ["ada@made-up-co.test"], phones: [], lifecycle_stage: "contact", roles: [], source: "web", consent: consentFromSource("web", AT), relationship: "business", visibility: "business", legacy_refs: [] })
  const saved = await h.decide(waitingContact({ name: "Ada", email: "ada@made-up-co.test" }), "save", "business")
  const personal = await h.decide(await h.undo(saved.activityId!), "save", "personal")
  assert.equal(personal.inLookup, false)
  const dismissed = await h.decide(await h.undo(personal.activityId!), "dismiss")
  assert.equal(dismissed.inLookup, undefined)
  assert.equal(h.store.people.get(known.id)!.archived, undefined)
})

/** Someone the founder holds as personal, whom he linked by hand to a company known only through them. */
async function heldAtPrivateCompany(h: ReturnType<typeof intake>, over: Partial<Person> = {}) {
  const lee = await h.store.createPerson({ name: "Lee Sample", emails: ["x@gmail.com"], phones: [], lifecycle_stage: "contact", roles: [], source: "google_contacts", consent: consentFromSource("google_contacts", AT), relationship: "personal", visibility: "private", legacy_refs: [], ...over })
  const quiet = await h.store.createOrganization({ name: "Quiet Example Co", roles: [], visibility: "private", legacy_refs: [] })
  await h.store.createAffiliation({ person_id: lee.id, organization_id: quiet.id, role: "works_at", active: true })
  const seenByStaff = () => JSON.stringify(crmView(h.store, STAFF))
  return { lee, quiet, seenByStaff, visibility: () => h.store.orgs.get(quiet.id)!.visibility }
}
const fromPhone = () => waitingContact({ name: "Lee", email: "x@gmail.com" })

test("phone intake: Business, or Lead, on someone held as personal opens the company he linked them to by hand, logged; Undo closes it", async () => {
  for (const [decision, relationship] of [["save", "business"], ["promote", undefined]] as const) {
    const h = intake()
    const c = await heldAtPrivateCompany(h)
    assert.ok(!c.seenByStaff().includes("Quiet Example Co"))
    const r = await h.decide(fromPhone(), decision, relationship)
    assert.equal(r.person!.id, c.lee.id)
    assert.equal(c.visibility(), "business", decision)
    assert.ok(c.seenByStaff().includes("Quiet Example Co"), "staff see it")
    const log = [...h.store.activities.values()].filter((a) => a.organization_id === c.quiet.id)
    assert.deepEqual(log.map((a) => a.change?.[0]), [{ field: "visibility", before: "private", after: "business", winner: "crm" }])
    assert.ok(h.store.triage.has(log[0].id), "never an inbox arrival")
    assert.ok(!JSON.stringify(log).includes(c.lee.name), "the entry names no one")

    await h.undo(r.activityId!)
    assert.equal(h.store.people.get(c.lee.id)!.relationship, "personal")
    assert.equal(c.visibility(), "private", "a tap taken back leaves nothing open")
    assert.ok(!c.seenByStaff().includes("Quiet Example Co"), "nor a history entry naming it")
  }
})

test("phone intake: a company opened by the contact's work email is private again after Undo, and the arrival is still in the inbox", async () => {
  for (const [who, make] of [
    ["someone new", async () => {}],
    ["someone held as personal", async (s: MemoryStore) => void (await s.createPerson({ name: "Lee Sample", emails: ["lee@quiet.test"], phones: [], lifecycle_stage: "contact", roles: [], source: "manual", consent: consentFromSource("manual", AT), relationship: "personal", visibility: "private", legacy_refs: [] }))],
    ["someone already a business contact", async (s: MemoryStore) => void (await s.createPerson({ name: "Lee Sample", emails: ["lee@quiet.test"], phones: [], lifecycle_stage: "contact", roles: [], source: "web", consent: consentFromSource("web", AT), relationship: "business", visibility: "business", legacy_refs: [] }))],
  ] as Array<[string, (s: MemoryStore) => Promise<void>]>) {
    for (const [decision, relationship] of [["save", "business"], ["promote", undefined]] as const) {
      const h = intake()
      const label = `${who}, ${decision}`
      await make(h.store)
      const quiet = await h.store.createOrganization({ name: "Quiet Example Co", domain: "quiet.test", roles: [], visibility: "private", legacy_refs: [] })
      const visibility = () => h.store.orgs.get(quiet.id)!.visibility
      const r = await h.decide(waitingContact({ name: "Lee", email: "lee@quiet.test" }, "business"), decision, relationship)
      assert.equal(visibility(), "business", label)
      const again = await h.undo(r.activityId!)
      assert.equal(visibility(), "private", `${label}: a tap taken back leaves nothing open`)
      const staff = crmView(h.store, STAFF)
      assert.ok(!JSON.stringify(staff).includes("Quiet Example Co") && !JSON.stringify(staff).includes(quiet.id), `${label}: nor anything naming it`)
      if (who === "someone new") assert.deepEqual(inboxOf(staff).map((a) => a.id), [r.activityId], `${label}: staff still see the arrival`)
      // Decided again, about the stored arrival this time, and taken back again.
      const second = await h.decide(again, decision, relationship)
      assert.equal(visibility(), "business", `${label}: decided again`)
      await h.undo(second.activityId!)
      assert.equal(visibility(), "private", `${label}: and undone again`)

      // Personal first, which links no company; then Business on the arrival it left stored.
      const p = intake()
      await make(p.store)
      const co = await p.store.createOrganization({ name: "Quiet Example Co", domain: "quiet.test", roles: [], visibility: "private", legacy_refs: [] })
      const personal = await p.decide(waitingContact({ name: "Lee", email: "lee@quiet.test" }), "save", "personal")
      const business = await p.decide(await p.undo(personal.activityId!), decision, relationship)
      assert.equal(p.store.orgs.get(co.id)!.visibility, "business", `${label}, after Personal`)
      await p.undo(business.activityId!)
      assert.equal(p.store.orgs.get(co.id)!.visibility, "private", `${label}, after Personal, undone`)
    }
  }
})

test("phone intake: after an Undo, a staff member's decision on a contact the CRM already had opens no company and records none", async () => {
  const h = intake()
  await h.store.createPerson({ name: "Lee Sample", emails: ["lee@quiet.test"], phones: [], lifecycle_stage: "contact", roles: [], source: "web", consent: consentFromSource("web", AT), relationship: "business", visibility: "business", legacy_refs: [] })
  const quiet = await h.store.createOrganization({ name: "Quiet Example Co", domain: "quiet.test", roles: [], visibility: "private", legacy_refs: [] })
  const first = await h.decide(waitingContact({ name: "Lee", email: "lee@quiet.test" }, "business"), "save", "business")
  const again = await h.undo(first.activityId!)
  await triageActivity(h.store, h.leads, { activity: again, decision: "save", actor: "staff@434media.com", relationship: "business" }, [])
  assert.equal(h.store.orgs.get(quiet.id)!.visibility, "private")
  assert.equal(h.store.triage.get(again.id)?.undo?.companies_opened, undefined)
})

test("phone intake: a company that was already open stays open through Undo, a second decision and a second Undo", async () => {
  const h = intake()
  await h.store.createPerson({ name: "Lee Sample", emails: ["lee@open.test"], phones: [], lifecycle_stage: "contact", roles: [], source: "web", consent: consentFromSource("web", AT), relationship: "business", visibility: "business", legacy_refs: [] })
  const open = await h.store.createOrganization({ name: "Open Example Co", domain: "open.test", roles: [], visibility: "business", legacy_refs: [] })
  const first = await h.decide(waitingContact({ name: "Lee", email: "lee@open.test" }, "business"), "save", "business")
  const second = await h.decide(await h.undo(first.activityId!), "save", "business")
  await h.undo(second.activityId!)
  assert.equal(h.store.orgs.get(open.id)!.visibility, "business")
})

test("undo: a company an old inquiry opened by its website is private again; one that was open before stays open", async () => {
  for (const [before, after] of [["private", "private"], ["business", "business"]] as const) {
    const h = intake()
    const quiet = await h.store.createOrganization({ name: "Quiet Example Co", domain: "quiet.test", roles: [], visibility: before, legacy_refs: [] })
    const inquiry = { ...waitingContact({ name: "Lee", email: "x@gmail.com", website: "quiet.test" }, "business"), id: "form:1", type: "form_submission", source: "web" } as Activity
    const r = await h.decide(inquiry, "save")
    assert.equal(h.store.orgs.get(quiet.id)!.visibility, "business", before)
    await undoTriage(h.store, h.leads, { activityId: r.activityId!, actor: OWNER, founder: true })
    assert.equal(h.store.orgs.get(quiet.id)!.visibility, after, before)
  }
})

test("phone intake: Business after an Undo opens the company linked by hand in between", async () => {
  const h = intake()
  const first = await h.decide(waitingContact({ name: "Noor Sample", phone: "210-555-0101" }), "save", "business")
  const again = await h.undo(first.activityId!)
  const quiet = await h.store.createOrganization({ name: "Quiet Example Co", roles: [], visibility: "private", legacy_refs: [] })
  await h.store.createAffiliation({ person_id: first.person!.id, organization_id: quiet.id, role: "works_at", active: true })
  await h.decide(again, "save", "business")
  assert.equal(h.store.orgs.get(quiet.id)!.visibility, "business")
})

test("phone intake: Personal opens nothing, nor does Business on someone who already was, nor a link that has ended", async () => {
  const personal = intake()
  const a = await heldAtPrivateCompany(personal)
  await personal.decide(fromPhone(), "save", "personal")
  assert.equal(a.visibility(), "private", "Personal")

  for (const visibility of ["business", "restricted"] as const) {
    const already = intake()
    const b = await heldAtPrivateCompany(already, { relationship: "business", visibility })
    await already.decide(fromPhone(), "save", "business")
    assert.equal(b.visibility(), "private", `already business (${visibility}): nothing about them changed`)
  }

  const ended = intake()
  const c = await heldAtPrivateCompany(ended)
  for (const link of ended.activeLinks(c.lee.id)) await ended.store.updateAffiliation(link.id, { active: false })
  await ended.decide(fromPhone(), "save", "business")
  assert.equal(c.visibility(), "private", "an ended link")
})

test("phone intake: when the company does not open, he is told, it stays private, and the decision itself is kept", async () => {
  const h = intake()
  const c = await heldAtPrivateCompany(h)
  h.store.updateOrganization = async () => {
    throw new Error("unavailable")
  }
  await refused(h.decide(fromPhone(), "save", "business"), 502)
  assert.equal(c.visibility(), "private")
  assert.equal(h.store.people.get(c.lee.id)!.relationship, "business")
  assert.equal(h.store.triage.size, 1, "the arrival is decided, not left waiting")
  assert.ok(!c.seenByStaff().includes("Quiet Example Co"))
})

// ── 8. Move and restore ─────────────────────────────────────────────────────────────────────────────────────────

test("move: one mark with who, when, why and the run; links ended and kept; a note kept; every step logged and out of the inbox", async () => {
  const store = new MemoryStore()
  const a = await arrival(store, "Casey Example", "casey@made-up-co.test")
  const link = [...store.affs.values()].find((x) => x.person_id === a.person.id)!
  const mark = await move(store, { kind: "organization", id: (a.organization as Organization).id, reason: "phone-note", endLinks: [link], note: "Made Up Co Co Founder" })
  assert.equal(mark.by, MOVER)
  assert.equal(mark.at, AT)
  assert.equal(mark.reason, "phone-note")
  assert.equal(mark.via, "cleanup")
  assert.equal(mark.run_id, "run-1")
  assert.deepEqual(mark.before.ended_links, [{ id: link.id, person_id: a.person.id, organization_id: link.organization_id, role: link.role }])
  assert.equal(store.affs.get(link.id)?.active, false)
  const note = store.activities.get(mark.before.note_activity_id!)
  assert.equal(note?.body, "Made Up Co Co Founder")
  const log = [...store.activities.values()].find((x) => x.type === "record_edit")!
  assert.equal(log.organization_id, (a.organization as Organization).id)
  assert.deepEqual(log.change?.[0].after, { reason: "phone-note", via: "cleanup", run_id: "run-1", ended_links: 1 })
  for (const id of [note!.id, log.id]) assert.ok(store.triage.has(id), "triaged at once: never in the inbox")
  assert.deepEqual(store.orgs.get((a.organization as Organization).id)?.archived, mark)
})

test("move: refused twice, refused for a merged or missing record, a link that does not touch it, or an unknown reason", async () => {
  const store = new MemoryStore()
  const a = await arrival(store, "Casey Example", "casey@made-up-co.test")
  const b = await arrival(store, "Drew Example", "drew@second-example.test")
  await move(store, { kind: "person", id: a.person.id })
  await refused(move(store, { kind: "person", id: a.person.id }), 409, "already_in_lookup")
  // Two movers at once: the store's own read refuses the second.
  await refused(store.setLookupMark("person", a.person.id, normalizeArchivedMark(WHOLE_MARK)!), 409, "already_in_lookup")
  await refused(move(store, { kind: "person", id: "nobody" }), 404, "not_found")
  const otherLink = [...store.affs.values()].find((x) => x.person_id === b.person.id)!
  await refused(move(store, { kind: "organization", id: (a.organization as Organization).id, endLinks: [otherLink] }), 400, "bad_link")
  await refused(move(store, { kind: "person", id: b.person.id, reason: "whatever" as never }), 400, "bad_reason")
  store.people.set(b.person.id, { ...(store.people.get(b.person.id) as Person), merged_into: a.person.id })
  await refused(move(store, { kind: "person", id: b.person.id }), 409, "merged")
})

test("restore: the mark is cleared, the links its move ended are reopened, and the restore is logged", async () => {
  const store = new MemoryStore()
  const a = await arrival(store, "Casey Example", "casey@made-up-co.test")
  const link = [...store.affs.values()].find((x) => x.person_id === a.person.id)!
  await move(store, { kind: "person", id: a.person.id, endLinks: [link] })
  assert.equal(crmView(store, STAFF).people.length, 0)
  const back = await restoreFromLookup(store, { kind: "person", id: a.person.id, actor: MOVER, viewer: FOUNDER, via: "admin", now: () => AT })
  assert.equal(isInLookup(back), false)
  assert.equal(store.affs.get(link.id)?.active, true)
  const v = crmView(store, STAFF)
  assert.deepEqual(v.people.map((p) => p.id), [a.person.id])
  assert.ok(v.affiliations.some((x) => x.id === link.id))
  const logs = [...store.activities.values()].filter((x) => x.type === "record_edit")
  assert.equal(logs.length, 2)
  assert.equal(logs[1].summary, "Restored from the Lookup")
  await refused(restoreFromLookup(store, { kind: "person", id: a.person.id, actor: MOVER, viewer: FOUNDER, via: "admin" }), 409, "not_in_lookup")
  // Restored, they are a person again for every path: an arrival matches them.
  assert.equal((await ensurePerson(store, { contact: { email: "casey@made-up-co.test" }, source: "web", at: AT })).person.id, a.person.id)
})

// ── 9. Records read from the old lists ──────────────────────────────────────────────────────────────────────────

const clientRow = (id: string, over: Partial<ClientRecord> = {}) =>
  ({ id, name: `Sample ${id}`, company_name: "", email: "", status: "prospect", created_at: AT, updated_at: AT, ...over }) as ClientRecord
const leadRow = (id: string, over: Partial<Lead> = {}) =>
  ({ id, name: `Sample ${id}`, company: "", email: "", source: "manual", status: "new", created_at: AT, updated_at: AT, ...over }) as Lead

async function moveOldPerson(store: MemoryStore, adapted: CoreBundle[], id: string) {
  const view = wholeView(store, adapted)
  const saved = await saveOldPerson(store, view, view.people.find((p) => p.id === id)!, MOVER)
  await move(store, { kind: "person", id: saved.id })
  return saved
}
async function moveOldOrganization(store: MemoryStore, adapted: CoreBundle[], id: string) {
  const saved = await saveOldOrganization(store, wholeView(store, adapted).organizations.find((o) => o.id === id)!)
  await move(store, { kind: "organization", id: saved.id })
  return saved
}

test("old lists: a client row's person and company move to the Lookup as stored copies, and restore whole", async () => {
  const store = new MemoryStore()
  const row = Object.freeze(clientRow("c1", { name: "Pim Placeholder", company_name: "Northwind Example", email: "pim@northwind-example.test", phone: "210-555-0142" }))
  const keep = clientRow("c2", { name: "Ona Sample", company_name: "Southbay Example", email: "ona@southbay-example.test" })
  const adapted = [adaptClient(row), adaptClient(keep)]
  assert.equal(crmView(store, STAFF, adapted).people.length, 2)

  const person = await moveOldPerson(store, adapted, "client:c1:primary")
  const company = await moveOldOrganization(store, adapted, "client:c1")
  assert.equal(person.added_by, OLD_LIST_ADDED_BY)
  const crm = crmView(store, FOUNDER, adapted)
  assert.deepEqual(crm.people.map((p) => p.name), ["Ona Sample"])
  assert.deepEqual(crm.organizations.map((o) => o.name), ["Southbay Example"])
  const lookup = lookupView(store, FOUNDER, adapted)
  assert.deepEqual(lookup.people.map((p) => [p.id, p.name, p.phones[0], !!p.read_only]), [[person.id, "Pim Placeholder", "210-555-0142", false]])
  assert.deepEqual(lookup.organizations.map((o) => o.id), [company.id])

  const wall = await lookupWall("pim@northwind-example.test", { personByEmail: (e) => store.findPersonByEmail(e) })
  assert.equal(wall.kind, "refuse", "nobody writes to a person in the Lookup")

  for (const [kind, id] of [["person", person.id], ["organization", company.id]] as const) {
    await restoreFromLookup(store, { kind, id, actor: MOVER, viewer: FOUNDER, via: "admin", now: () => AT })
  }
  const back = crmView(store, STAFF, adapted)
  assert.deepEqual(back.people.map((p) => p.name).sort(), ["Ona Sample", "Pim Placeholder"], "once each")
  assert.equal(back.organizations.length, 2)
  assert.ok(back.affiliations.some((a) => a.person_id === person.id && a.organization_id === company.id), "their company comes back with them")
})

test("old lists: every old row behind a company goes with it, and a later lead of the same name still shows its company", async () => {
  const store = new MemoryStore()
  // Three rows with one company name: two client rows and a lead, none with a company domain.
  const adapted = [
    adaptClient(clientRow("c1", { company_name: "Placeholder Works" })),
    adaptClient(clientRow("c2", { company_name: "Placeholder Works LLC" })),
    adaptLead(leadRow("l1", { company: "placeholder works", email: "x@gmail.com" })),
  ]
  const [shown] = crmView(store, STAFF, adapted).organizations
  assert.deepEqual(oldOrganizationIds(shown).sort(), ["client:c1", "client:c2", "org:name:placeholder works"])
  await moveOldOrganization(store, adapted, shown.id)
  assert.equal(crmView(store, STAFF, adapted).organizations.length, 0, "no other row brings it back")

  const later = adaptLead(leadRow("l2", { company: "Placeholder Works" }))
  const crm = crmView(store, STAFF, [...adapted, later])
  assert.deepEqual(crm.organizations.map((o) => o.legacy_refs), [[{ collection: "leads", id: "l2" }]])
})

test("old lists: the Clients tab leaves out rows in the Lookup, never an opportunity, its client or an active client", async () => {
  const store = new MemoryStore()
  const rows = [
    clientRow("gone", { email: "gone@example.test" }),
    clientRow("half", { contacts: [{ id: "k1", name: "Kept Sample", email: "kept@example.test" }, { id: "k2", name: "Gone Sample", email: "gone2@example.test" }] as ClientRecord["contacts"] }),
    clientRow("company-only", { name: "Quiet Placeholder", company_name: "Quiet Placeholder" }),
    clientRow("stays", { email: "stays@example.test" }),
    clientRow("parent", { email: "parent@example.test" }),
    clientRow("active", { email: "active@example.test", status: "active" }),
    clientRow("deal", { email: "gone@example.test", is_opportunity: true, client_id: "parent" }),
  ]
  const adapted = rows.map(adaptClient)
  for (const id of ["client:gone:primary", "client-contact:half:k2", "client:parent:primary", "client:active:primary"]) await moveOldPerson(store, adapted, id)
  await moveOldOrganization(store, adapted, "client:company-only")
  const hidden = clientRowsInLookup(rows, [...store.people.values()], [...store.orgs.values()])
  assert.deepEqual([...hidden].sort(), ["company-only", "gone"])
  assert.equal(clientRowsInLookup(rows, [], []).size, 0)
})

test("old lists: every list that reads client rows leaves the Lookup's out, and a failed read hides nothing", () => {
  for (const f of ["app/api/admin/crm/clients/route.ts", "app/api/admin/followups/route.ts", "app/api/cron/lead-followup-digest/route.ts"]) {
    assert.match(read(f), /withoutLookupRows/, f)
  }
  assert.match(read("lib/core-model/client-rows.ts"), /catch \(err\) \{[\s\S]*return clients\n/)
})

/**
 * Offline. The Cleanup classifier (TSK-117; lib/core-model/cleanup.ts), on invented records. Every name and address
 * here is made up.
 *   1. each tie keeps a person on its own, and a person with none moves, as `personal` or `not-tied`;
 *   1b. a phone contact with no work email stays when a full name or phone number matches a record; a first name or a
 *      short number never matches;
 *   1c. spelling and middle names still match, and someone at a current client, open lead or recent customer stays, by
 *       email domain or by the phone's company note, whether or not their link to a company made from it is still open;
 *   2. two-way mail counts only both ways, inside 12 months, and never from a broadcast;
 *   3. the stage rule keeps a lead or customer, and the counts say when it is the only tie;
 *   4. organizations: own, set up, named, mailed both ways, linked to a staying person, or on a staying person's
 *      domain stay; a phone-note organization moves even with one staying person, whose link ends and who keeps a note;
 *   5. records already in the Lookup, read-time records and merged records are left alone;
 *   6. the counts line;
 *   7. records from the old lists: none is planned without the reviewed list; with it, only a named one moves, a firm tie
 *      still holds it, one nobody read stays, and a company goes when nobody left is linked to it.
 *
 * Run: tsx --test lib/__tests__/core-model-cleanup.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import type { Activity, Affiliation, Organization, Person } from "../../types/core-model"
import { classifyCleanup, countOf, countsLine, notesLikeName, twoWayFromActivities, type CleanupSources } from "../core-model/cleanup"
import { emptyAddressBook } from "../core-model/address-book"
import { companyNoteKey, personNameKeys, phoneKey } from "../core-model/identity"

const NOW = "2026-12-15T15:00:00.000Z"
const OLD = "2025-11-01T15:00:00.000Z"
const RECENT = "2026-10-01T15:00:00.000Z"

function person(id: string, emails: string[], extra: Partial<Person> = {}): Person {
  return {
    id,
    name: `Sample ${id}`,
    emails,
    phones: [],
    lifecycle_stage: "contact",
    roles: [],
    consent: { email: { status: "none", basis: "none", source: "manual", at: "" } },
    source: "google_contacts",
    visibility: "private",
    relationship: "personal",
    added_by: "google-contacts-sync",
    legacy_refs: [],
    created_at: OLD,
    updated_at: OLD,
    ...extra,
  } as Person
}

function org(id: string, extra: Partial<Organization> = {}): Organization {
  return { id, name: `Placeholder ${id}`, roles: [], visibility: "business", legacy_refs: [], created_at: OLD, updated_at: OLD, ...extra }
}

function link(id: string, person_id: string, organization_id: string, extra: Partial<Affiliation> = {}): Affiliation {
  return { id, person_id, organization_id, role: "works_at", active: true, created_at: OLD, updated_at: OLD, ...extra }
}

function mail(id: string, direction: "sent" | "received", from: string, to: string[], at: string, extra: Partial<Activity["email"]> = {}): Activity {
  return {
    id,
    type: "email",
    source: "manual",
    occurred_at: at,
    contact: {},
    summary: "Mail",
    email: { direction, from, to, cc: [], subject: "Hello", ...extra },
    triaged: true,
    created_at: at,
  } as Activity
}

const NONE: CleanupSources = {
  sourceEmails: [],
  taskPersonIds: [],
  taskEmails: [],
  projectEmails: [],
  teamEmails: [],
  namedDomains: [],
  namedOrganizations: [],
}

const view = (people: Person[], organizations: Organization[] = [], affiliations: Affiliation[] = [], activities: Activity[] = []) => ({
  people,
  organizations,
  affiliations,
  activities,
})

const decisionOf = (plan: ReturnType<typeof classifyCleanup>, id: string) =>
  [...plan.people, ...plan.organizations].find((d) => d.id === id)

test("1. each tie keeps a person; a person with none moves", () => {
  const people = [
    person("a", ["a@example.test"]),
    person("b1", ["b1@example.test"]),
    person("b2", ["b2@example.test"]),
    person("d", ["d@example.test"]),
    person("e", ["e@example.test"], { consent: { email: { status: "granted", basis: "subscribed", source: "newsletter", at: OLD } } }),
    person("f1", ["f1@434media.com"]),
    person("f2", ["f2@example.test"]),
    person("g", ["g@example.test"], { added_by: "staff@434media.com", source: "manual" }),
    person("none-personal", ["np@example.test"]),
    person("none-business", ["nb@example.test"], { relationship: "business", visibility: "business" }),
    person("agent-added", ["ag@example.test"], { added_by: "intake-agent", relationship: "business" }),
  ]
  const plan = classifyCleanup(view(people), {
    ...NONE,
    sourceEmails: ["A@Example.test "],
    taskPersonIds: ["b1"],
    taskEmails: ["b2@example.test"],
    projectEmails: ["d@example.test"],
    teamEmails: ["f2@example.test"],
  }, NOW)
  assert.deepEqual(decisionOf(plan, "a")?.ties, ["source"])
  assert.deepEqual(decisionOf(plan, "b1")?.ties, ["task"])
  assert.deepEqual(decisionOf(plan, "b2")?.ties, ["task"])
  assert.deepEqual(decisionOf(plan, "d")?.ties, ["project"])
  assert.deepEqual(decisionOf(plan, "e")?.ties, ["consent"])
  assert.deepEqual(decisionOf(plan, "f1")?.ties, ["team"])
  assert.deepEqual(decisionOf(plan, "f2")?.ties, ["team"])
  assert.deepEqual(decisionOf(plan, "g")?.ties, ["hand"])
  assert.equal(decisionOf(plan, "none-personal")?.decision, "move")
  assert.equal(decisionOf(plan, "none-personal")?.reason, "personal")
  assert.equal(decisionOf(plan, "none-business")?.reason, "not-tied")
  assert.equal(decisionOf(plan, "agent-added")?.decision, "move", "an agent's add is not a person's add")
  assert.deepEqual(plan.counts.people, { stored: 11, stay: 8, move: 3, move_personal: 1, move_business: 2 })
  assert.equal(plan.counts.people_ties.task, 2)
})

test("1b. a phone contact with no work email stays on a matching full name or phone number", () => {
  const people = [
    person("by-name", [], { name: "Zoë Sample-Tester" }),
    person("other-email", ["home@example.test"], { name: "Quill Placeholder Jr." }),
    person("by-phone", [], { name: "Q", phones: ["+1 (210) 555-0142"] }),
    person("last-first", [], { name: "Avery Mockname" }),
    person("first-only", [], { name: "Avery" }),
    person("short-phone", [], { name: "Front Desk Nobody", phones: ["555-0142"] }),
    person("stranger", [], { name: "Wren Unlisted", phones: ["210-555-0199"] }),
  ]
  const plan = classifyCleanup(view(people), {
    ...NONE,
    matchNames: ["zoe sample tester", "Quill Placeholder", "Mockname, Avery", "Avery", "", " "],
    matchPhones: ["210.555.0142", "555-0142", ""],
  }, NOW)
  for (const id of ["by-name", "other-email", "by-phone", "last-first"]) assert.deepEqual(decisionOf(plan, id)?.ties, ["match"], id)
  for (const id of ["first-only", "short-phone", "stranger"]) assert.equal(decisionOf(plan, id)?.decision, "move", id)
  assert.equal(plan.counts.people_ties.match, 4)
  assert.match(countsLine(plan.counts), /Kept by: match 4\./)
  assert.deepEqual(personNameKeys("someone@example.test"), [], "an address is not a name")
  assert.equal(phoneKey(undefined), "")
})

test("1c. a name matches across spacing, middle names, nicknames and titles", () => {
  const same = (a: string, b: string) => personNameKeys(a).some((k) => personNameKeys(b).includes(k))
  assert.ok(same("Ona DeSample", "ona de sample"))
  assert.ok(same("Pim Middle Placeholder", "Pim Placeholder"))
  assert.ok(same("Pim \u201cPimmy\u201d Placeholder", "Placeholder, Pim"))
  assert.ok(same("Dr. Pim Placeholder III", "pim placeholder"))
  assert.ok(!same("Pim Placeholder", "Ona Placeholder"))
  assert.ok(!same("The Sample Center", "The Other Center"), "a venue's first and last words are not a name")
  assert.deepEqual(personNameKeys("Dr. Pim"), [], "a title and one word is still one word")
})

test("1c. someone at a current client, open lead or recent customer stays", () => {
  const people = [
    person("on-domain", ["ona@client.test"]),
    person("on-site", ["pim@customer.test"]),
    person("in-note", []),
    person("ended", []),
    person("elsewhere", ["x@other.test"]),
    person("free-mail", ["x@gmail.com"]),
  ]
  const orgs = [org("note", { name: "Pim's boss, Sample Works TX" }), org("past", { name: "Sample Works" }), org("other", { name: "Unrelated" })]
  const links = [link("1", "in-note", "note"), link("2", "ended", "past", { active: false }), link("3", "elsewhere", "other")]
  const plan = classifyCleanup(view(people, orgs, links), {
    ...NONE,
    currentNames: ["SampleWorks, LLC", "Co", ""],
    currentDomains: ["billing@client.test", "https://www.customer.test/about", "x@gmail.com"],
  }, NOW)
  for (const id of ["on-domain", "on-site", "in-note"]) assert.deepEqual(decisionOf(plan, id)?.ties, ["customer"], id)
  for (const id of ["ended", "elsewhere", "free-mail"]) assert.equal(decisionOf(plan, id)?.decision, "move", id)
  assert.equal(decisionOf(plan, "note")?.reason, "phone-note", "the note itself still moves, and its text is kept")
  assert.deepEqual(decisionOf(plan, "note")?.note_people, ["in-note"])
  assert.match(countsLine(plan.counts), /Kept by: customer 3\./)
  assert.equal(companyNoteKey("Co"), "")
})

test("1c. the phone's own company text keeps someone at a current client, after a move ended their link to it", () => {
  const book = (...companies: (string | undefined)[]) => ({ address_book: { ...emptyAddressBook(), organizations: companies.map((name) => ({ name })) } })
  const people = [
    person("in-text", [], book(undefined, "Pim's boss, Sample Works TX")),
    person("other-text", [], book("Unrelated")),
    person("no-text", [], book()),
  ]
  const note = org("note", { name: "Pim's boss, Sample Works TX", archived: { at: OLD, by: "founder@example.test", reason: "phone-note", via: "cleanup", before: { ended_links: [] } } })
  const plan = classifyCleanup(view(people, [note], [link("1", "in-text", "note", { active: false })]), { ...NONE, currentNames: ["SampleWorks, LLC"] }, NOW)
  assert.deepEqual(decisionOf(plan, "in-text")?.ties, ["customer"])
  for (const id of ["other-text", "no-text"]) assert.equal(decisionOf(plan, id)?.decision, "move", id)
})

test("2. two-way mail: both ways, inside 12 months, never a broadcast", () => {
  const acts = [
    mail("s1", "sent", "me@434media.com", ["both@example.test"], RECENT),
    mail("r1", "received", "Both@Example.test", ["me@434media.com"], RECENT),
    mail("s2", "sent", "me@434media.com", ["oneway@example.test"], RECENT),
    mail("s3", "sent", "me@434media.com", ["stale@example.test"], OLD),
    mail("r3", "received", "stale@example.test", ["me@434media.com"], OLD),
    mail("s4", "sent", "me@434media.com", ["blast@example.test"], RECENT, { path: "broadcast" }),
    mail("r4", "received", "blast@example.test", ["me@434media.com"], RECENT),
  ]
  assert.deepEqual([...twoWayFromActivities(acts, NOW)].sort(), ["both@example.test"])
  const people = [person("both", ["both@example.test"]), person("oneway", ["oneway@example.test"]), person("scan", ["scan@example.test"])]
  const plan = classifyCleanup(view(people, [], [], acts), { ...NONE, twoWayEmails: ["scan@example.test"] }, NOW)
  assert.deepEqual(decisionOf(plan, "both")?.ties, ["mail"])
  assert.equal(decisionOf(plan, "oneway")?.decision, "move")
  assert.deepEqual(decisionOf(plan, "scan")?.ties, ["mail"], "the inbox scan's list counts too")
})

test("3. a lead or customer stays; the counts flag the stage as the only tie", () => {
  const people = [
    person("lead", ["lead@example.test"], { lifecycle_stage: "lead", relationship: "business" }),
    person("cust", ["cust@example.test"], { lifecycle_stage: "customer", relationship: "business" }),
  ]
  const plan = classifyCleanup(view(people), { ...NONE, sourceEmails: ["cust@example.test"] }, NOW)
  assert.deepEqual(decisionOf(plan, "lead")?.ties, ["stage"])
  assert.deepEqual(decisionOf(plan, "cust")?.ties, ["source", "stage"])
  assert.equal(plan.counts.stage_only, 1)
  assert.match(countsLine(plan.counts), /Check first: 1 lead or client stays only because of their stage\./)
})

test("4. organizations: each rule that keeps one, and the phone-note rule", () => {
  const stay = person("stay", ["stay@acme.test"], { relationship: "business", source: "manual", added_by: "staff@434media.com" })
  const gone = person("gone", ["gone@example.test"])
  const orgs = [
    org("own", { own: true, domain: "434media.com" }),
    org("setup", { roles: ["vendor"] }),
    org("rates", { rates: "By the hour" }),
    org("named-domain", { domain: "client.test" }),
    org("named-name", { name: "The Named Company, Inc." }),
    org("linked", { domain: "linked.test" }),
    org("domain", { domain: "acme.test" }),
    org("note", { name: "Coach at the gym" }),
    org("note-2", { name: "Second note" }),
    org("loose", { domain: "loose.test" }),
    org("mailed", { domain: "mailed.test" }),
  ]
  const links = [
    link("l1", "stay", "linked"),
    link("l2", "stay", "note"),
    link("l3", "gone", "note-2"),
    link("l4", "gone", "loose"),
  ]
  const plan = classifyCleanup(view([stay, gone], orgs, links), {
    ...NONE,
    namedDomains: ["https://www.client.test/about"],
    namedOrganizations: ["named company"],
    twoWayDomains: ["mailed.test"],
  }, NOW)
  assert.deepEqual(decisionOf(plan, "own")?.ties, ["own"])
  assert.deepEqual(decisionOf(plan, "setup")?.ties, ["set_up"])
  assert.deepEqual(decisionOf(plan, "rates")?.ties, ["set_up"])
  assert.deepEqual(decisionOf(plan, "named-domain")?.ties, ["named"])
  assert.deepEqual(decisionOf(plan, "named-name")?.ties, ["named"])
  assert.deepEqual(decisionOf(plan, "linked")?.ties, ["linked"])
  assert.deepEqual(decisionOf(plan, "domain")?.ties, ["domain"])
  assert.deepEqual(decisionOf(plan, "mailed")?.ties, ["mail"])

  const note = decisionOf(plan, "note")
  assert.equal(note?.decision, "move")
  assert.equal(note?.reason, "phone-note", "a phone note moves even with one staying person")
  assert.deepEqual(note?.end_links, ["l2"])
  assert.deepEqual(note?.note_people, ["stay"])
  assert.equal(decisionOf(plan, "note-2")?.reason, "phone-note")
  assert.equal(decisionOf(plan, "note-2")?.end_links, undefined, "a link to a person who moves is not ended here")
  assert.equal(decisionOf(plan, "loose")?.reason, "not-tied")
  assert.equal(plan.counts.links_ended, 1)
  assert.equal(plan.counts.notes_kept, 1)
  assert.deepEqual(plan.counts.organizations, { stored: 11, stay: 8, move: 3, move_phone_note: 2, move_not_tied: 1 })
})

test("4b. a no-domain organization with two people is not a phone note", () => {
  const a = person("a", ["a@example.test"], { added_by: "staff@434media.com", source: "manual" })
  const b = person("b", ["b@example.test"])
  const plan = classifyCleanup(view([a, b], [org("two")], [link("x", "a", "two"), link("y", "b", "two")]), NONE, NOW)
  assert.deepEqual(decisionOf(plan, "two")?.ties, ["linked"])
})

test("4c. an inactive link does not keep an organization", () => {
  const a = person("a", ["a@example.test"], { added_by: "staff@434media.com", source: "manual" })
  const plan = classifyCleanup(view([a], [org("ended", { domain: "ended.test" })], [link("x", "a", "ended", { active: false })]), NONE, NOW)
  assert.equal(decisionOf(plan, "ended")?.decision, "move")
})

test("5. already in the Lookup, read-time and merged records are left alone", () => {
  const mark = { at: OLD, by: "x@example.test", reason: "not-tied", via: "cleanup", before: { ended_links: [] } } as Person["archived"]
  const people = [
    person("marked", ["m@example.test"], { archived: mark }),
    person("read", ["r@example.test"], { read_only: true }),
    person("merged", ["g@example.test"], { merged_into: "other" }),
  ]
  const plan = classifyCleanup(view(people, [org("o-marked", { archived: mark })]), NONE, NOW)
  assert.equal(plan.people.length, 0)
  assert.equal(plan.organizations.length, 0)
  assert.deepEqual(plan.counts.already_in_lookup, { people: 1, organizations: 1 })
})

test("6. the counts line and the notes-like name rule", () => {
  const plan = classifyCleanup(view([person("p", ["p@example.test"])]), NONE, NOW)
  assert.equal(
    countsLine(plan.counts),
    "People: 0 stay, 1 moves (1 personal, 0 business, tied to nothing). Organizations: 0 stay, 0 move (0 made from phone notes, 0 tied to nothing).",
  )
  assert.equal(notesLikeName("Mom"), true)
  assert.equal(notesLikeName("Plumber, north side"), true)
  assert.equal(notesLikeName("Placeholder Works"), false)
})

test("6b. a count of one reads in the singular; zero and more in the plural", () => {
  assert.equal(countOf(1, "person", "people"), "1 person")
  assert.equal(countOf(0, "person", "people"), "0 people")
  assert.equal(countOf(1200, "record", "records"), "1,200 records")
  const base = classifyCleanup(view([person("p", ["p@example.test"])]), NONE, NOW).counts
  const ones = {
    ...base,
    people: { ...base.people, stay: 1, move: 1, move_personal: 1, move_business: 0 },
    organizations: { ...base.organizations, stay: 1, move: 1, move_phone_note: 1, move_not_tied: 0 },
    links_ended: 1,
    stage_only: 1,
  }
  assert.equal(
    countsLine(ones),
    "People: 1 stays, 1 moves (1 personal, 0 business, tied to nothing). " +
      "Organizations: 1 stays, 1 moves (1 made from a phone note, 0 tied to nothing). " +
      "1 link to a phone-note company ends; that person keeps the text as a note. " +
      "Check first: 1 lead or client stays only because of their stage.",
  )
  const twos = { ...ones, links_ended: 2, stage_only: 2, organizations: { ...ones.organizations, move_phone_note: 2 } }
  assert.match(countsLine(twos), /\(2 made from phone notes, /)
  assert.match(countsLine(twos), /2 links to phone-note companies end; those people keep the text as a note\./)
  assert.match(countsLine(twos), /Check first: 2 leads or clients stay only because of their stage\./)
})

// ── 7. Records read from the old lists ──────────────────────────────────────────────────────────────────────────

const oldPerson = (id: string, emails: string[], extra: Partial<Person> = {}) =>
  person(id, emails, { read_only: true, relationship: "business", visibility: "business", source: "manual", added_by: undefined, lifecycle_stage: "lead", ...extra })
const oldOrg = (id: string, extra: Partial<Organization> = {}) => org(id, { read_only: true, roles: ["prospect"], ...extra })

test("7. old lists: only a reviewed record moves, and a firm tie still holds it", () => {
  const people = [
    oldPerson("client:1:primary", ["noise@example.test"]),
    oldPerson("client:2:primary", ["unread@example.test"]),
    oldPerson("client:3:primary", ["mailed@example.test"]),
    oldPerson("client:4:primary", ["tasked@example.test"]),
    oldPerson("client:5:primary", ["ona@client.test"]),
    oldPerson("lead:6", ["x@gmail.com"]),
    oldPerson("form:7", ["test+one@434media.com"], { consent: { email: { status: "granted", basis: "requested_contact", source: "web", at: OLD } }, source: "web" }),
    oldPerson("client:8:primary", ["roster@434media.com"]),
    person("phone-twin", [], { name: "Pim Placeholder" }),
    person("phone-other", [], { name: "Ona Placeholder" }),
  ]
  const reviewedIds = ["client:1:primary", "client:3:primary", "client:4:primary", "client:5:primary", "lead:6", "form:7", "client:8:primary", "phone-twin"]
  const sources: CleanupSources = {
    ...NONE,
    // An old row is its own source, and a phone contact matches the old row with the same name.
    sourceEmails: people.flatMap((p) => p.emails),
    matchNames: ["Pim Placeholder", "Ona Placeholder"],
    taskEmails: ["tasked@example.test"],
    twoWayEmails: ["mailed@example.test"],
    teamEmails: ["roster@434media.com"],
    currentDomains: ["client.test"],
    currentEmails: ["x@gmail.com"],
  }
  const without = classifyCleanup(view(people), sources, NOW)
  assert.equal(without.counts.old_lists, undefined)
  assert.deepEqual(without.people.map((d) => d.id).sort(), ["phone-other", "phone-twin"], "without the list, no old record is planned")

  const plan = classifyCleanup(view(people), { ...sources, reviewedIds }, NOW)
  for (const id of ["client:1:primary", "form:7", "phone-twin"]) assert.equal(decisionOf(plan, id)?.decision, "move", id)
  assert.equal(decisionOf(plan, "client:1:primary")?.old_list, true)
  assert.equal(decisionOf(plan, "phone-twin")?.old_list, undefined)
  assert.equal(decisionOf(plan, "client:2:primary"), undefined, "nobody read it, so it is not planned")
  for (const [id, tie] of [["client:3:primary", "mail"], ["client:4:primary", "task"], ["client:5:primary", "customer"], ["lead:6", "customer"], ["client:8:primary", "team"]]) {
    assert.equal(decisionOf(plan, id)?.decision, "stay", id)
    assert.ok(decisionOf(plan, id)?.ties.includes(tie), `${id}: ${decisionOf(plan, id)?.ties}`)
  }
  assert.equal(decisionOf(plan, "phone-other")?.decision, "stay", "a stored record nobody named keeps every tie")
  assert.deepEqual(plan.counts.old_lists, { people_stay: 6, people_move: 2, organizations_stay: 0, organizations_move: 0, held: 5 })
  assert.deepEqual(plan.counts.people, { stored: 2, stay: 1, move: 1, move_personal: 1, move_business: 0 })
})

test("7b. old lists: a company goes when everyone linked to it goes, or it was read with nobody on it", () => {
  const people = [oldPerson("client:a:primary", []), oldPerson("client:b:primary", []), oldPerson("client:c:primary", []), oldPerson("client:h:primary", ["h@staying.test"])]
  const orgs = [
    oldOrg("client:a"),
    oldOrg("client:b"),
    oldOrg("client:empty-read"),
    oldOrg("client:empty-unread"),
    oldOrg("client:named", { name: "Project Placeholder LLC" }),
    oldOrg("client:mailed", { domain: "mailed.test" }),
    oldOrg("client:staying-domain", { domain: "staying.test" }),
    org("stored-read", { roles: ["prospect"] }),
    org("stored-unread", { roles: ["prospect"] }),
  ]
  const links = [
    link("1", "client:a:primary", "client:a", { read_only: true, role: "prospect" }),
    link("2", "client:b:primary", "client:b", { read_only: true, role: "prospect" }),
    link("3", "client:c:primary", "client:b", { read_only: true, role: "prospect" }),
  ]
  const plan = classifyCleanup(view(people, orgs, links), {
    ...NONE,
    twoWayDomains: ["mailed.test"],
    firmOrganizations: ["Project Placeholder"],
    reviewedIds: ["client:a:primary", "client:b:primary", "client:empty-read", "client:named", "client:mailed", "client:staying-domain", "stored-read"],
  }, NOW)
  const move = plan.organizations.filter((d) => d.decision === "move").map((d) => d.id).sort()
  assert.deepEqual(move, ["client:a", "client:empty-read", "stored-read"])
  assert.deepEqual(decisionOf(plan, "client:b")?.ties, ["linked"], "one person on it stays")
  assert.deepEqual(decisionOf(plan, "client:named")?.ties, ["named"])
  assert.deepEqual(decisionOf(plan, "client:mailed")?.ties, ["named"])
  assert.deepEqual(decisionOf(plan, "client:staying-domain")?.ties, ["domain"])
  assert.deepEqual(decisionOf(plan, "client:empty-unread")?.decision, "stay", "nobody read it")
  assert.deepEqual(decisionOf(plan, "stored-unread")?.ties, ["set_up"])
  assert.equal(plan.counts.old_lists?.organizations_move, 2)
  assert.equal(plan.counts.old_lists?.organizations_stay, 5)
  assert.equal(plan.counts.organizations.move, 1)
  assert.match(countsLine(plan.counts), /^From the old client, lead and form lists: 2 people stay, 2 move; 5 companies stay, 2 move\. 3 records were listed to move and kept/)
})

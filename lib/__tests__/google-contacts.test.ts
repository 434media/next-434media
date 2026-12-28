/**
 * Offline. The Google Contacts sync (434-context `04 Build/434_Core_Data_Model_Spec.md`, "The Google Contacts sync:
 * one way, from the phone"; interface contract 1.5 §2), against a fake People API and the in-memory core store:
 *   1. the import mapping: the name, emails, phones, job title and labels, and nothing else (the founder's rule of
 *      2026-12-28), personal unless labeled Business; a business contact's company comes from a business email domain,
 *      never from the phone's company field (TSK-117's company rule), and a personal contact gets none;
 *   2. the import saves directly (nothing waits in the inbox) and hands over to the sync token;
 *   3. incremental: a new phone contact waits in the inbox as personal (business when labeled); a deletion in Google
 *      deletes nothing here; an expired token resyncs, and only contacts changed since the last pass arrive;
 *   4. latest edit wins against Google, keeping the overwritten value in the activity history; a stored copy from before
 *      the rule never puts a personal detail there, and a note typed in the CRM is never touched;
 *   5. read only (TSK-117): the client makes two GETs and nothing else, so no call can create, change or delete a contact;
 *      an edit in the CRM stays in the CRM;
 *   6. OAuth: the read-only contacts scope alone, offline access, the broader grant from before TSK-117 flagged, and the
 *      routes gated to the founder who is a super admin.
 *
 * Run: tsx --test lib/__tests__/google-contacts.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { AddressBook, Person } from "../../types/core-model"
import { normalizeAddressBook, personalDetailsIn, personFieldsFromBook } from "../core-model/address-book"
import { fromGooglePerson, relationshipFromLabels, type GooglePerson } from "../google-contacts/mapping"
import {
  ALLOWED,
  CONTACTS_SCOPE,
  GOOGLE_REVOKE_URL,
  GOOGLE_TOKEN_URL,
  GcError,
  authorizeUrl,
  completeConnect,
  disconnect,
  grantIsReadOnly,
  peopleRequest,
  requestRefusal,
  scopeIsReadOnlyContacts,
  type GcDeps,
  type GcTokenRecord,
} from "../google-contacts/client"
import {
  runSync,
  type ContactGroup,
  type PeopleApi,
  type PendingArrival,
  type PendingStore,
  type SyncState,
} from "../google-contacts/sync"
import { sealJson } from "../quickbooks"
import { AT, MemoryStore } from "./helpers/core-memory-store"

const ROOT = join(__dirname, "..", "..")
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8")

const BUSINESS_GROUP = "contactGroups/biz1"
const FAMILY_GROUP = "contactGroups/fam1"

function gp(id: string, over: Partial<GooglePerson> & { updateTime?: string } = {}): GooglePerson {
  const { updateTime, ...rest } = over
  return {
    resourceName: `people/c${id}`,
    etag: `etag-${id}-1`,
    metadata: { sources: [{ type: "CONTACT", id, etag: `src-${id}-1`, updateTime: updateTime ?? "2026-11-13T09:00:00Z" }] },
    names: [{ givenName: `Given${id}`, familyName: "Example" }],
    ...rest,
  }
}

const FULL: GooglePerson = gp("100", {
  names: [{ givenName: "Ana", familyName: "Reyes", middleName: "Q", honorificSuffix: "Jr." }],
  nicknames: [{ value: "Annie" }],
  emailAddresses: [
    { value: "Ana@AlamoLabs.example", type: "work" },
    { value: "ana.home@example.com", type: "home" },
  ],
  phoneNumbers: [
    { value: "210-555-0100", type: "mobile" },
    { value: "210-555-0101", type: "Studio line" },
  ],
  addresses: [{ formattedValue: "1 Main St, San Antonio, TX", streetAddress: "1 Main St", city: "San Antonio", region: "TX", countryCode: "US", type: "work" }],
  birthdays: [{ date: { month: 4, day: 2 } }],
  events: [{ date: { year: 2015, month: 6, day: 1 }, type: "anniversary" }],
  urls: [{ value: "https://alamolabs.example", type: "work" }],
  relations: [{ person: "Sam Reyes", type: "spouse" }],
  userDefined: [{ key: "Met at", value: "AIM 2025" }],
  biographies: [{ value: "Prefers text.", contentType: "TEXT_PLAIN" }],
  memberships: [{ contactGroupMembership: { contactGroupResourceName: BUSINESS_GROUP } }],
  photos: [{ url: "https://example.com/ana.jpg" }],
  organizations: [{ name: "Alamo Labs", title: "Producer", department: "Events" }],
})

/** What FULL holds that must never reach the CRM. */
const DROPPED = ["Annie", "1 Main St", "anniversary", "https://alamolabs.example", "Sam Reyes", "AIM 2025", "Prefers text.", "ana.jpg", "Alamo Labs", "Events"]

const GROUP_NAMES = new Map([
  [BUSINESS_GROUP, "Business"],
  [FAMILY_GROUP, "Family"],
])

// ── Fakes ───────────────────────────────────────────────────────────────────────────────────────────────────────

class FakeApi implements PeopleApi {
  pages: Array<{ connections: GooglePerson[]; nextPageToken?: string; nextSyncToken?: string }> = []
  syncPages: Array<{ connections: GooglePerson[]; nextPageToken?: string; nextSyncToken?: string }> = []
  expireSyncToken = false
  groups: ContactGroup[] = [
    { resourceName: BUSINESS_GROUP, name: "Business", groupType: "USER_CONTACT_GROUP" },
    { resourceName: FAMILY_GROUP, name: "Family", groupType: "USER_CONTACT_GROUP" },
    { resourceName: "contactGroups/myContacts", name: "myContacts", groupType: "SYSTEM_CONTACT_GROUP" },
  ]
  calls: string[] = []
  async list(opts: { pageToken?: string; syncToken?: string }) {
    this.calls.push(`list ${opts.syncToken ? "sync" : "full"} ${opts.pageToken ?? ""}`.trim())
    if (opts.syncToken) {
      if (this.expireSyncToken) {
        this.expireSyncToken = false
        throw new GcError("expired", "expired_sync_token", false, 400)
      }
      return this.syncPages.shift() ?? { connections: [], nextSyncToken: opts.syncToken }
    }
    return this.pages.shift() ?? { connections: [], nextSyncToken: "sync-x" }
  }
  async listGroups() {
    this.calls.push("listGroups")
    return this.groups
  }
}

class MemoryPending implements PendingStore {
  map = new Map<string, PendingArrival>()
  async get(rn: string) {
    return this.map.get(rn) ?? null
  }
  async put(a: PendingArrival) {
    this.map.set(a.resource_name, a)
  }
  async remove(rn: string) {
    this.map.delete(rn)
  }
}

function harness(state: Partial<SyncState> = {}) {
  const store = new MemoryStore()
  const api = new FakeApi()
  const pending = new MemoryPending()
  let st: SyncState = { phase: "import", ...state }
  const knownBusiness = new Set<string>()
  let clock = Date.parse("2026-11-13T12:00:00Z")
  const deps = {
    api,
    store,
    pending,
    cohorts: [] as never[],
    state: {
      async read() {
        return { ...st }
      },
      async write(s: SyncState) {
        st = { ...s }
      },
    },
    people: {
      async byResourceName(rn: string) {
        return [...store.people.values()].find((p) => p.google?.resource_name === rn) ?? null
      },
      async all() {
        return [...store.people.values()].filter((p) => !p.merged_into)
      },
      async knownBusinessEmails() {
        return knownBusiness
      },
    },
    // Every timestamp the sync takes moves the clock one second, so a budget can be measured in contacts.
    now: () => new Date((clock += 1000)).toISOString(),
    nowMs: () => clock,
    budgetMs: undefined as number | undefined,
  }
  return {
    store,
    api,
    pending,
    deps,
    knownBusiness,
    state: () => st,
    person: (rn: string) => [...store.people.values()].find((p) => p.google?.resource_name === rn) as Person,
  }
}

// ── 1. Mapping ──────────────────────────────────────────────────────────────────────────────────────────────────

test("mapping: the name, emails, phones, job title and labels come over, and nothing else", () => {
  const m = fromGooglePerson(FULL, GROUP_NAMES)
  assert.equal(m.resource_name, "people/c100")
  assert.equal(m.etag, "etag-100-1")
  assert.deepEqual(m.contact_source, { id: "100", etag: "src-100-1" })
  assert.equal(m.update_time, "2026-11-13T09:00:00Z")
  const b = m.book
  assert.deepEqual(b.name, { given: "Ana", family: "Reyes", middle: "Q", prefix: undefined, suffix: "Jr." })
  assert.deepEqual(b.emails, [{ value: "Ana@AlamoLabs.example", type: "work" }, { value: "ana.home@example.com", type: "home" }])
  assert.deepEqual(b.phones, [{ value: "210-555-0100", type: "mobile" }, { value: "210-555-0101", type: "Studio line" }])
  assert.deepEqual(b.labels, ["Business"])
  assert.deepEqual(b.organizations, [{ title: "Producer" }])
  assert.deepEqual(personalDetailsIn(b), [])
  for (const dropped of DROPPED) assert.ok(!JSON.stringify(m).includes(dropped), dropped)
})

test("mapping: a contact with no name is called by its email or phone, never by its nickname or company field", () => {
  const nameOf = (over: Partial<GooglePerson>) => personFieldsFromBook(fromGooglePerson(gp("101", { names: [], ...over }), GROUP_NAMES).book).name
  const personal = { nicknames: [{ value: "Annie" }], organizations: [{ name: "Do not call before noon" }] }
  assert.equal(nameOf({ ...personal, emailAddresses: [{ value: "Ana@example.com" }], phoneNumbers: [{ value: "210-555-0100" }] }), "ana@example.com")
  assert.equal(nameOf({ ...personal, phoneNumbers: [{ value: "210-555-0100" }] }), "210-555-0100")
  assert.equal(nameOf(personal), "")
})

test("mapping: personal unless labeled Business (any case); system groups are not labels", () => {
  assert.equal(relationshipFromLabels(["Business"]), "business")
  assert.equal(relationshipFromLabels(["business "]), "business")
  assert.equal(relationshipFromLabels(["Family"]), "personal")
  assert.equal(relationshipFromLabels([]), "personal")
})

// ── 2. Import ───────────────────────────────────────────────────────────────────────────────────────────────────

test("import: every contact is saved directly, personal unless labeled Business, with the link and business details only", async () => {
  const h = harness()
  const friend = gp("200", {
    names: [{ givenName: "Pat", familyName: "Friend" }],
    phoneNumbers: [{ value: "210-555-0142", type: "mobile" }],
    emailAddresses: [{ value: "pat@example.com" }],
    memberships: [{ contactGroupMembership: { contactGroupResourceName: FAMILY_GROUP } }],
    organizations: [{ name: "Sunrise Bakery", title: "Owner" }],
  })
  h.api.pages = [{ connections: [FULL], nextPageToken: "p2" }, { connections: [friend], nextSyncToken: "sync-1" }]
  const r = await runSync(h.deps)
  assert.equal(r.imported, 2)
  assert.equal(h.pending.map.size, 0, "the import fills no inbox")
  assert.deepEqual([...h.store.activities.keys()].filter((id) => !h.store.triage.has(id)), [], "every import activity is triaged")

  const ana = h.person("people/c100")
  assert.equal(ana.relationship, "business")
  assert.equal(ana.visibility, "business")
  assert.equal(ana.source, "google_contacts")
  assert.equal(ana.consent.email.status, "none", "the address book carries no consent")
  assert.deepEqual(ana.emails, ["ana@alamolabs.example", "ana.home@example.com"], "emails stay a list")
  assert.deepEqual(ana.phones, ["210-555-0100", "210-555-0101"], "phones stay a list")
  assert.equal(ana.title, "Producer")
  assert.equal(ana.notes, undefined, "a note on the phone is not a note in the CRM")
  assert.equal(ana.google?.etag, "etag-100-1")
  assert.equal(ana.google?.resource_name, "people/c100")

  const pat = h.person("people/c200")
  assert.equal(pat.relationship, "personal")
  assert.equal(pat.visibility, "private")
  // The company rule (TSK-117): a personal contact gets no Organization, whatever the phone's company field says, and
  // the field itself stays on the phone.
  assert.equal([...h.store.affs.values()].find((a) => a.person_id === pat.id), undefined)
  assert.equal([...h.store.orgs.values()].some((o) => o.name === "Sunrise Bakery"), false)
  assert.deepEqual(pat.address_book?.organizations, [{ title: "Owner" }])
  const stored = JSON.stringify([[...h.store.people.values()], [...h.store.activities.values()]])
  for (const dropped of [...DROPPED, "Sunrise Bakery"]) assert.ok(!stored.includes(dropped), dropped)
  // A business contact's company comes from their business email domain, never the phone's company field.
  const anaAff = [...h.store.affs.values()].find((a) => a.person_id === ana.id)
  assert.equal(anaAff?.role, "works_at")
  const anaOrg = h.store.orgs.get(anaAff!.organization_id)
  assert.equal(anaOrg?.domain, "alamolabs.example")
  assert.equal(anaOrg?.name, "alamolabs.example", "named for its domain until a person or the lookup names it")
  assert.equal(anaOrg?.visibility, "business")
  assert.equal(h.store.orgs.size, 1, "no Organization made by name")

  assert.equal(h.state().phase, "sync")
  assert.equal(h.state().sync_token, "sync-1")
  assert.ok(h.state().last_synced_at)
})

test("import: an email that already belongs to a business record imports as business, and an existing Person is linked, not copied", async () => {
  const h = harness()
  h.knownBusiness.add("lead@example.com")
  const { person: existing } = await (await import("../core-model/service")).ensurePerson(h.store, {
    contact: { name: "Existing Client", email: "client@example.com" },
    source: "web",
    at: AT,
    stage: "customer",
  })
  h.api.pages = [
    {
      connections: [
        gp("300", { emailAddresses: [{ value: "lead@example.com" }] }),
        gp("301", { emailAddresses: [{ value: "Client@Example.com" }], names: [{ givenName: "Phone", familyName: "Name" }] }),
      ],
      nextSyncToken: "s",
    },
  ]
  const r = await runSync(h.deps)
  assert.equal(h.person("people/c300").relationship, "business")
  assert.equal(r.linked, 1)
  const linked = h.store.people.get(existing.id) as Person
  assert.equal(linked.google?.resource_name, "people/c301")
  assert.equal(linked.name, "Existing Client", "the CRM's name is kept; Google's is in the address book")
  assert.equal(linked.lifecycle_stage, "customer")
  assert.equal(h.store.people.size, 2)
})

test("import: a contact labeled Business opens the private company on their work address; a personal one does not", async () => {
  const h = harness()
  const company = (domain: string) => h.store.createOrganization({ name: `Company at ${domain}`, domain, roles: [], visibility: "private", legacy_refs: [] })
  const labs = await company("alamolabs.example")
  const quiet = await company("quiet.example")
  h.api.pages = [{ connections: [FULL, gp("201", { names: [{ givenName: "Pat", familyName: "Friend" }], emailAddresses: [{ value: "pat@quiet.example" }] })], nextSyncToken: "s" }]
  await runSync(h.deps)
  assert.equal(h.person("people/c100").relationship, "business")
  assert.equal(h.store.orgs.get(labs.id)?.visibility, "business")
  assert.equal(h.store.orgs.get(quiet.id)?.visibility, "private")
})

// ── 3. Incremental ──────────────────────────────────────────────────────────────────────────────────────────────

test("incremental: a new phone contact waits in the inbox as personal; a Business-labeled one as business; nothing is stored", async () => {
  const h = harness({ phase: "sync", sync_token: "s1", last_synced_at: "2026-11-13T08:00:00Z" })
  h.api.syncPages = [
    {
      connections: [
        gp("400", { names: [{ givenName: "New", familyName: "Friend" }] }),
        gp("401", { memberships: [{ contactGroupMembership: { contactGroupResourceName: BUSINESS_GROUP } }] }),
      ],
      nextSyncToken: "s2",
    },
  ]
  const r = await runSync(h.deps)
  assert.equal(r.arrivals, 2)
  assert.equal(h.pending.map.get("people/c400")?.relationship, "personal")
  assert.equal(h.pending.map.get("people/c401")?.relationship, "business")
  assert.equal(h.store.writes, 0, "an arrival is not a Person until someone decides")
  assert.equal(h.state().sync_token, "s2")
})

test("incremental: a deletion in Google deletes nothing here: the Person is kept and marked, a waiting arrival forgotten", async () => {
  const h = harness()
  h.api.pages = [{ connections: [gp("500")], nextSyncToken: "s1" }]
  await runSync(h.deps)
  await h.pending.put({ resource_name: "people/c501", etag: "e", book: fromGooglePerson(gp("501"), GROUP_NAMES).book, groups: [], relationship: "personal", arrived_at: AT })
  h.api.syncPages = [
    {
      connections: [
        { resourceName: "people/c500", etag: "x", metadata: { deleted: true } },
        { resourceName: "people/c501", etag: "x", metadata: { deleted: true } },
      ],
      nextSyncToken: "s2",
    },
  ]
  const r = await runSync(h.deps)
  assert.equal(r.deleted_in_google, 1)
  const kept = h.person("people/c500")
  assert.ok(kept, "the Person still exists")
  assert.ok(kept.google?.deleted_at)
  assert.equal(h.pending.map.has("people/c501"), false)
})

test("incremental: an expired sync token means a full resync, and only contacts changed since the last pass arrive", async () => {
  const h = harness({ phase: "sync", sync_token: "old", last_synced_at: "2026-11-13T08:00:00Z" })
  h.api.expireSyncToken = true
  h.api.pages = [
    {
      connections: [
        gp("600", { updateTime: "2026-11-01T00:00:00Z" }), // dismissed long ago, untouched since: stays gone
        gp("601", { updateTime: "2026-11-13T10:00:00Z" }), // edited on the phone since the last pass: arrives
      ],
      nextSyncToken: "fresh",
    },
  ]
  const r = await runSync(h.deps)
  assert.ok(h.api.calls.includes("list sync"))
  assert.ok(h.api.calls.includes("list full"))
  assert.equal(r.arrivals, 1)
  assert.equal(h.pending.map.has("people/c600"), false)
  assert.equal(h.pending.map.has("people/c601"), true)
  assert.equal(h.state().phase, "sync")
  assert.equal(h.state().sync_token, "fresh")
})

// ── 4. Latest edit wins against Google ──────────────────────────────────────────────────────────────────────────

const mobile = (value: string) => [{ value, type: "mobile" }]

test("latest edit wins: a phone edit made after the CRM's edit wins, and the CRM's value is kept in the activity history", async () => {
  const h = harness()
  h.api.pages = [{ connections: [gp("700", { phoneNumbers: mobile("210-555-0100") })], nextSyncToken: "s1" }]
  await runSync(h.deps)
  const p = h.person("people/c700")
  await h.store.updatePerson(p.id, {
    address_book: { ...p.address_book!, phones: mobile("210-555-0101") },
    phones: ["210-555-0101"],
    address_book_edited_at: "2026-11-13T10:00:00Z",
  })
  h.api.syncPages = [{ connections: [gp("700", { phoneNumbers: mobile("210-555-0102"), updateTime: "2026-11-13T11:00:00Z", etag: "etag-700-2" })], nextSyncToken: "s2" }]
  await runSync(h.deps)
  const after = h.person("people/c700")
  assert.deepEqual(after.address_book?.phones, mobile("210-555-0102"))
  assert.deepEqual(after.phones, ["210-555-0102"])
  assert.equal(after.google?.etag, "etag-700-2")
  const history = [...h.store.activities.values()].find((a) => a.type === "address_book_change" && a.person_id === p.id)
  assert.deepEqual(history?.change, [{ field: "phones", before: mobile("210-555-0101"), after: mobile("210-555-0102"), winner: "google" }])
  assert.equal(h.store.triage.has(history!.id), true, "history does not fill the inbox")
  assert.equal(history?.visibility, "private", "a personal contact's history is private")
})

test("latest edit wins: a CRM edit made after the phone's keeps the CRM value and records the phone's", async () => {
  const h = harness()
  h.api.pages = [{ connections: [gp("710", { phoneNumbers: mobile("210-555-0100") })], nextSyncToken: "s1" }]
  await runSync(h.deps)
  const p = h.person("people/c710")
  await h.store.updatePerson(p.id, { address_book: { ...p.address_book!, phones: mobile("210-555-0101") }, address_book_edited_at: "2026-11-13T12:30:00Z" })
  h.api.syncPages = [{ connections: [gp("710", { phoneNumbers: mobile("210-555-0102"), updateTime: "2026-11-13T11:00:00Z" })], nextSyncToken: "s2" }]
  await runSync(h.deps)
  const after = h.person("people/c710")
  assert.deepEqual(after.address_book?.phones, mobile("210-555-0101"))
  const history = [...h.store.activities.values()].find((a) => a.type === "address_book_change")
  assert.deepEqual(history?.change, [{ field: "phones", before: mobile("210-555-0102"), after: mobile("210-555-0101"), winner: "crm" }])
})

/** Ana as the import stored her before the founder's rule of 2026-12-28: every detail, in the book and in the sync's copy. */
const OLD_BOOK: AddressBook = normalizeAddressBook({
  ...fromGooglePerson(FULL, GROUP_NAMES).book,
  nicknames: ["Annie"],
  addresses: [{ street: "1 Main St", city: "San Antonio" }],
  birthday: { month: 4, day: 2 },
  events: [{ date: { year: 2015, month: 6, day: 1 }, type: "anniversary" }],
  urls: [{ value: "https://alamolabs.example" }],
  relations: [{ person: "Sam Reyes", type: "spouse" }],
  custom_fields: [{ key: "Met at", value: "AIM 2025" }],
  notes: "Prefers text.",
  photo_url: "https://example.com/ana.jpg",
  organizations: [{ name: "Alamo Labs", title: "Producer", department: "Events" }],
})

for (const [stored, book, snapshot] of [
  ["the book and the sync's copy", OLD_BOOK, OLD_BOOK],
  ["the book alone", OLD_BOOK, undefined],
  ["the sync's copy alone", undefined, OLD_BOOK],
] as const) {
  test(`the rule: a sync over personal details still stored in ${stored} logs none of them, and leaves the CRM's note`, async () => {
    const h = harness()
    h.api.pages = [{ connections: [FULL], nextSyncToken: "s1" }]
    await runSync(h.deps)
    const p = h.person("people/c100")
    await h.store.updatePerson(p.id, {
      address_book: book ?? p.address_book,
      google: { ...p.google!, snapshot: snapshot ?? p.google!.snapshot },
      notes: "Signed the June contract.",
    })
    const before = new Set(h.store.activities.keys())
    // On the phone: a new number, a new title, and a change to nearly every detail the CRM does not hold.
    h.api.syncPages = [{
      connections: [{
        ...FULL,
        etag: "etag-100-2",
        nicknames: [{ value: "Nita" }],
        birthdays: [],
        biographies: [{ value: "Changed on the phone." }],
        phoneNumbers: [{ value: "210-555-0199", type: "mobile" }],
        organizations: [{ name: "Another private note", title: "Director" }],
      }],
      nextSyncToken: "s2",
    }]
    await runSync(h.deps)
    const after = h.person("people/c100")
    assert.deepEqual(after.phones, ["210-555-0199"])
    assert.equal(after.title, "Director")
    assert.equal(after.notes, "Signed the June contract.")
    const logged = [...h.store.activities.values()].filter((a) => !before.has(a.id))
    assert.deepEqual(logged.map((a) => a.change?.map((c) => c.field)), [["phones", "organizations"]])
    assert.deepEqual(logged[0].change?.[1], { field: "organizations", before: [{ title: "Producer" }], after: [{ title: "Director" }], winner: "google" })
    for (const v of [...DROPPED, "Nita", "Changed on the phone.", "Another private note"]) assert.ok(!JSON.stringify(logged).includes(v), v)
    // Nothing new from the phone is stored either; what was there before waits for the trim.
    for (const v of ["Nita", "Changed on the phone.", "Another private note"]) assert.ok(!JSON.stringify(after).includes(v), v)
    assert.deepEqual(personalDetailsIn(after.address_book), personalDetailsIn(book))
    assert.deepEqual(personalDetailsIn(after.google?.snapshot), personalDetailsIn(snapshot))
  })
}

test("the rule: a later change on the phone to nothing the CRM holds logs nothing, and leaves an edit made here", async () => {
  const h = harness()
  h.api.pages = [{ connections: [FULL], nextSyncToken: "s1" }]
  await runSync(h.deps)
  const p = h.person("people/c100")
  // The title was edited here. The sync's copy still holds the company beside the old title, and the phone's copy no
  // longer does: that is not a change to the title on the phone, so it must not win over the edit.
  await h.store.updatePerson(p.id, {
    title: "Partner",
    address_book: { ...OLD_BOOK, organizations: [{ name: "Alamo Labs", title: "Partner", department: "Events" }] },
    google: { ...p.google!, snapshot: OLD_BOOK },
    address_book_edited_at: "2026-11-13T10:00:00Z",
  })
  const count = h.store.activities.size
  const { metadata } = gp("100", { updateTime: "2026-11-13T11:00:00Z" })
  h.api.syncPages = [{ connections: [{ ...FULL, metadata, etag: "etag-100-2", biographies: [], birthdays: [], relations: [] }], nextSyncToken: "s2" }]
  await runSync(h.deps)
  assert.equal(h.store.activities.size, count)
  const after = h.person("people/c100")
  assert.equal(after.google?.etag, "etag-100-2")
  assert.equal(after.title, "Partner")
  assert.equal(after.address_book?.organizations[0].title, "Partner")
})

// ── 5. Read only (TSK-117) ──────────────────────────────────────────────────────────────────────────────────────

const KEY = Buffer.alloc(32, 7)
/** What the connection held before TSK-117: read and write. */
const BROAD_SCOPE = "https://www.googleapis.com/auth/contacts"

/** A connection with a stored grant, and a fake Google that records every request it gets. */
function connection(scope: string | null, answer: (url: string, init: RequestInit) => { status?: number; body?: unknown } = () => ({ body: {} })) {
  const sent: Array<{ method: string; url: string }> = []
  let record: GcTokenRecord | null =
    scope === null
      ? null
      : { version: 1, sealed: sealJson(KEY, { accessToken: "at", refreshToken: "rt", expiresAt: 9e15, scope }), connectedBy: "f@example.com", connectedAt: AT }
  const deps: GcDeps = {
    client: { clientId: "client.apps.example", clientSecret: "secret", redirectUri: "https://www.434media.com/cb", tokenKey: KEY },
    store: {
      async read() {
        return record
      },
      async write(_expected, next) {
        record = next
        return true
      },
      async remove() {
        record = null
      },
    },
    fetcher: (async (url: string | URL, init: RequestInit = {}) => {
      sent.push({ method: init.method ?? "GET", url: String(url) })
      const { status = 200, body = {} } = answer(String(url), init)
      return new Response(JSON.stringify(body), { status })
    }) as typeof fetch,
    nowMs: () => Date.parse(AT),
    log: () => {},
  }
  return { deps, sent, stored: () => record, setStored: (r: GcTokenRecord | null) => void (record = r) }
}

test("read only: the client allows two reads and refuses every call that could change a contact or a group", () => {
  assert.deepEqual(
    ALLOWED.map((r) => r.method),
    ["GET", "GET"],
  )
  assert.equal(requestRefusal("GET", "/v1/people/me/connections"), null)
  assert.equal(requestRefusal("GET", "/v1/contactGroups"), null)
  for (const [method, path] of [
    ["PATCH", "/v1/people/c1:updateContact"],
    ["POST", "/v1/people:createContact"],
    ["POST", "/v1/people:batchCreateContacts"],
    ["POST", "/v1/people:batchUpdateContacts"],
    ["POST", "/v1/people:batchDeleteContacts"],
    ["DELETE", "/v1/people/c1:deleteContact"],
    ["PATCH", "/v1/people/c1:updateContactPhoto"],
    ["DELETE", "/v1/people/c1:deleteContactPhoto"],
    ["POST", "/v1/contactGroups"],
    ["PUT", "/v1/contactGroups/abc"],
    ["DELETE", "/v1/contactGroups/abc"],
    ["POST", "/v1/contactGroups/abc/members:modify"],
    ["POST", "/v1/people/me/connections"],
    ["GET", "/v1/people/c1"],
  ]) {
    assert.ok(requestRefusal(method, path), `${method} ${path}`)
  }
})

test("read only: a People API request is always a GET, and one outside the two reads never leaves", async () => {
  const c = connection(CONTACTS_SCOPE)
  await peopleRequest(c.deps, "/v1/people/me/connections", { pageSize: "50" })
  await peopleRequest(c.deps, "/v1/contactGroups")
  assert.deepEqual(c.sent.map((r) => r.method), ["GET", "GET"])
  await assert.rejects(peopleRequest(c.deps, "/v1/people/c1:updateContact"), (e: unknown) => e instanceof GcError && e.code === "refused")
  assert.equal(c.sent.length, 2, "refused before anything was sent")
})

test("read only: no code in the sync names a call that writes to Google, and no route switches one on", () => {
  for (const f of ["client.ts", "sync.ts", "server.ts", "mapping.ts"]) {
    const src = read(`lib/google-contacts/${f}`)
    assert.doesNotMatch(src, /updateContact|createContact|deleteContact|batchCreate|batchUpdate|batchDelete|members:modify|resourceNamesTo/, f)
    assert.doesNotMatch(src, /method:\s*"(PATCH|PUT|DELETE)"/, f)
  }
  assert.doesNotMatch(read("app/api/admin/core/google-contacts/route.ts"), /export async function (PATCH|POST|PUT)/)
})

test("read only: an edit in the CRM stays in the CRM, and a run only reads", async () => {
  const h = harness()
  h.api.pages = [{ connections: [gp("800", { phoneNumbers: mobile("210-555-0100") })], nextSyncToken: "s1" }]
  await runSync(h.deps)
  const p = h.person("people/c800")
  await h.store.updatePerson(p.id, { address_book: { ...p.address_book!, phones: mobile("210-555-0101") }, phones: ["210-555-0101"], address_book_edited_at: "2026-11-13T12:30:00Z" })
  // The phone changes another field: that is taken, and his edit is kept.
  h.api.syncPages = [{ connections: [gp("800", { phoneNumbers: mobile("210-555-0100"), emailAddresses: [{ value: "gee@example.com" }], updateTime: "2026-11-13T12:40:00Z", etag: "etag-800-2" })], nextSyncToken: "s2" }]
  await runSync(h.deps)
  const after = h.person("people/c800")
  assert.deepEqual(after.address_book?.phones, mobile("210-555-0101"))
  assert.deepEqual(after.phones, ["210-555-0101"])
  assert.deepEqual(after.emails, ["gee@example.com"])
  assert.deepEqual(h.api.calls.filter((c) => !/^list(Groups| full| sync)/.test(c)), [])
})

// ── 6. OAuth and the gate ───────────────────────────────────────────────────────────────────────────────────────

test("oauth: the read-only contacts scope alone, offline access, consent prompt", () => {
  const u = new URL(authorizeUrl({ clientId: "client.apps.example", redirectUri: "https://www.434media.com/cb" }, "state123"))
  assert.equal(u.searchParams.get("scope"), "https://www.googleapis.com/auth/contacts.readonly")
  assert.equal(u.searchParams.get("access_type"), "offline")
  assert.equal(u.searchParams.get("prompt"), "consent")
  assert.equal(u.searchParams.get("include_granted_scopes"), null)
  assert.equal(scopeIsReadOnlyContacts(CONTACTS_SCOPE), true)
  assert.equal(scopeIsReadOnlyContacts(BROAD_SCOPE), false)
  assert.equal(scopeIsReadOnlyContacts(`${CONTACTS_SCOPE} ${BROAD_SCOPE}`), false)
  assert.equal(scopeIsReadOnlyContacts(`${CONTACTS_SCOPE} https://www.googleapis.com/auth/gmail.readonly`), false)
  assert.equal(scopeIsReadOnlyContacts(""), false)
})

test("oauth: a grant broader than read only is refused at the callback and nothing is stored", async () => {
  const token = (scope: string) => () => ({ body: { access_token: "a", refresh_token: "r", expires_in: 3600, scope } })
  const broad = connection(null, token(`${CONTACTS_SCOPE} ${BROAD_SCOPE}`))
  await assert.rejects(completeConnect(broad.deps, { code: "c", by: "f@example.com" }), (e: unknown) => e instanceof GcError && e.code === "scope")
  assert.equal(broad.stored(), null)
  const ok = connection(null, token(CONTACTS_SCOPE))
  await completeConnect(ok.deps, { code: "c", by: "f@example.com" })
  assert.ok(ok.stored())
  assert.equal(await grantIsReadOnly(ok.deps), true)
})

test("oauth: the broader grant from before TSK-117 is flagged and still reads, until he reconnects", async () => {
  const c = connection(BROAD_SCOPE)
  assert.equal(await grantIsReadOnly(c.deps), false)
  await peopleRequest(c.deps, "/v1/contactGroups")
  assert.equal(c.sent.length, 1, "the sync keeps working before the reconnect")
  c.setStored({ ...c.stored()!, sealed: "unreadable" })
  assert.equal(await grantIsReadOnly(c.deps), false, "a grant that cannot be read is not called read only")
  assert.equal(await grantIsReadOnly(connection(null).deps), false)
})

test("oauth: a refresh keeps the scope Google gives back, so the flag stays true to the grant", async () => {
  const c = connection(BROAD_SCOPE, (url) => (url === GOOGLE_TOKEN_URL ? { body: { access_token: "a2", expires_in: 3600, scope: BROAD_SCOPE } } : { body: {} }))
  c.setStored({ ...c.stored()!, sealed: sealJson(KEY, { accessToken: "at", refreshToken: "rt", expiresAt: 0, scope: BROAD_SCOPE }) })
  await peopleRequest(c.deps, "/v1/contactGroups")
  assert.equal(await grantIsReadOnly(c.deps), false)
})

test("oauth: a disconnect revokes with Google, says whether Google confirmed it, and drops the stored token either way", async () => {
  const yes = connection(BROAD_SCOPE)
  assert.deepEqual(await disconnect(yes.deps), { revoked: true })
  assert.ok(yes.sent[0].url.startsWith(GOOGLE_REVOKE_URL))
  assert.equal(yes.stored(), null)
  const no = connection(BROAD_SCOPE, () => ({ status: 400 }))
  assert.deepEqual(await disconnect(no.deps), { revoked: false })
  assert.equal(no.stored(), null)
})

test("oauth: every Google Contacts route is the founder who is a super admin; the cron runs under the cron secret", () => {
  const guard = read("lib/google-contacts/guard.ts")
  assert.match(guard, /await requireFounder\(where\)/)
  assert.match(guard, /isCrmSuperAdmin\(auth\.session\.email\)/)
  for (const r of ["route.ts", "connect/route.ts", "callback/route.ts", "disconnect/route.ts", "sync/route.ts"]) {
    const src = read(`app/api/admin/core/google-contacts/${r}`)
    assert.match(src, /requireContactsOwner\(/, r)
  }
  assert.match(read("app/api/admin/core/google-contacts/callback/route.ts"), /pending\.by !== gate\.session\.email/)
  assert.match(read("app/api/cron/google-contacts-sync/route.ts"), /runCronJob\("google-contacts-sync"/)
  assert.ok(JSON.parse(read("vercel.json")).crons.some((c: { path: string }) => c.path === "/api/cron/google-contacts-sync"))
})

test("oauth: the token is sealed with its own key and kept in Firestore, never in the repository", () => {
  const server = read("lib/google-contacts/server.ts")
  assert.match(server, /google_contacts_connection/)
  assert.match(read("lib/google-contacts/client.ts"), /sealJson\(deps\.client\.tokenKey/)
  assert.match(read("lib/google-contacts/client.ts"), /GOOGLE_CONTACTS_TOKEN_KEY/)
})

// ── 7. The time budget (production, 2026-11-14: one 200-contact page outran the 300 s function) ─────────────────

test("budget: a page larger than the budget stops mid-page, saves, and the next run continues without duplicates", async () => {
  const h = harness()
  // Ten contacts on one page; half have no email, which no address can de-duplicate.
  const page = Array.from({ length: 10 }, (_, i) =>
    gp(`9${i}`, i % 2 ? { emailAddresses: [{ value: `p${i}@example.com` }] } : { emailAddresses: [] }),
  )
  h.api.pages = [{ connections: page, nextSyncToken: "s-after-import" }]
  h.deps.budgetMs = 4_000 // about four contacts on the harness clock (one second per contact)
  const first = await runSync(h.deps)
  assert.equal(first.stopped_on_budget, true)
  assert.equal(first.done, false)
  assert.ok(first.imported > 0 && first.imported < 10, `imported ${first.imported}`)
  assert.equal(h.state().phase, "import", "still importing")
  assert.equal(h.state().page_token, undefined, "the page token did not move past the unfinished page")
  assert.equal(h.state().last_result?.stopped_on_budget, true, "the run saved its place before stopping")
  // Every Person made so far is linked: a run cut off between contacts leaves no unlinked copy.
  assert.ok([...h.store.people.values()].every((p) => p.google?.resource_name))

  // The next run reads the same page again (the token did not move) and has time to finish.
  h.api.pages = [{ connections: page, nextSyncToken: "s-after-import" }]
  h.deps.budgetMs = 10_000_000
  const second = await runSync(h.deps)
  assert.equal(second.done, true)
  assert.equal(first.imported + second.imported, 10)
  assert.equal(h.store.people.size, 10, "no contact was imported twice")
  const rns = [...h.store.people.values()].map((p) => p.google?.resource_name)
  assert.equal(new Set(rns).size, 10)
  assert.equal(h.state().phase, "sync")
  assert.equal(h.state().sync_token, "s-after-import")
  assert.deepEqual([...h.store.activities.keys()].filter((id) => !h.store.triage.has(id)), [], "nothing was left in the inbox")
})

test("budget: the budget is checked before every contact, and both callers leave headroom under 300 s", () => {
  const sync = read("lib/google-contacts/sync.ts")
  assert.match(sync, /for \(const raw of page\.connections \?\? \[\]\) \{\s*\/\/[^\n]*\n(\s*\/\/[^\n]*\n)*\s*if \(outOfTime\(\)\)/)
  const server = read("lib/google-contacts/server.ts")
  assert.match(server, /runSyncNow\(budgetMs = 200_000\)/)
  assert.match(server, /pageSize: "50"/)
  for (const f of ["app/api/cron/google-contacts-sync/route.ts", "app/api/admin/core/google-contacts/sync/route.ts"]) {
    assert.match(read(f), /export const maxDuration = 300/, f)
  }
})

test("budget: a Person an earlier cut-off run created without its link is linked, not copied", async () => {
  const h = harness()
  // What the first production run could leave: the Person written, the Google link not yet (no email to match on).
  const { ensurePerson } = await import("../core-model/service")
  const { person: orphan } = await ensurePerson(h.store, {
    contact: { name: "Given95 Example" },
    source: "google_contacts",
    at: AT,
    actor: "google-contacts-sync",
    relationship: "personal",
    allowPrivate: true,
  })
  h.api.pages = [{ connections: [gp("95", { emailAddresses: [] })], nextSyncToken: "s" }]
  const r = await runSync(h.deps)
  assert.equal(r.relinked, 1)
  assert.equal(r.imported, 0)
  assert.equal(h.store.people.size, 1)
  assert.equal(h.store.people.get(orphan.id)?.google?.resource_name, "people/c95")
})

test("budget: a contact read again with the same etag is not written again", async () => {
  const h = harness()
  h.api.pages = [{ connections: [gp("96"), gp("97")], nextSyncToken: "s1" }]
  await runSync(h.deps)
  const writes = h.store.writes
  h.api.syncPages = [{ connections: [gp("96"), gp("97")], nextSyncToken: "s2" }]
  await runSync(h.deps)
  assert.equal(h.store.writes, writes)
})

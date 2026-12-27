/**
 * Offline. Whose a deal is, and what follows from it for one answer and one save (TSK-179; lib/deal-owners.ts,
 * lib/deal-amounts.ts). Founder, 2026-12-27: a salesperson sees "only the deals they they have created or assigned to
 * them". Pure functions only; every route is called in lib/__tests__/deal-amounts.test.ts. Every name, address and figure
 * is invented.
 */
import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import type { User } from "../session-cookie"
import {
  assigneeAddress,
  assigneeKey,
  dealCreatorStamp,
  dealReaderAt,
  dealViewerAt,
  dealViewerOf,
  isDealCreator,
  isTheirDeal,
  mayGiveDeal,
  maySeeDeal,
  ownerKey,
  personKey,
  withoutDealOwners,
  type DealViewer,
} from "../deal-owners"
import { amountsScope, analyticsEventsForViewer, clientForViewer, clientSaveFor, clientsForViewer, dealsForViewer, pipelineForViewer } from "../deal-amounts"

beforeEach(() => {
  process.env.ADMIN_FOUNDER_EMAIL = "founder@example.test, founder.second@example.test"
})

const FOUNDER: DealViewer = { founder: true, address: "founder@example.test" }
const at = (name: string): DealViewer => ({ founder: false, address: `${name}@example.test` })
const [CREATOR, ASSIGNEE, NEITHER] = [at("creator"), at("assignee"), at("neither")]
const NOBODY: DealViewer = { founder: false, address: "" }
const PITCH = 48123 // canon: invented figure
const RETAINER = 24171 // canon: invented figure
const DEAL = Object.freeze({
  id: "d", title: "Spring film", is_opportunity: true, created_by: "creator@example.test", assigned_to: "Invented Assignee", assigned_to_key: "assignee@example.test",
  pitch_value: PITCH, value: PITCH, monthly_retainer: RETAINER,
})
const ACCOUNT = Object.freeze({ id: "a", company_name: "Example Works", is_opportunity: false, created_by: "creator@example.test", assigned_to: "Invented Assignee", monthly_retainer: RETAINER, lifetime_value: PITCH })

// ── Whose a deal is ───────────────────────────────────────────────────────────────────────────────────────────────

test("a deal is theirs when they created it or it is assigned to their sign-in address, and by nothing else", () => {
  for (const field of ["created_by", "assigned_to_key"]) {
    for (const v of ["seller@example.test", " SELLER@Example.TEST "]) assert.equal(isTheirDeal("Seller@example.test ", { [field]: v }), true, `${field} ${v}`)
    for (const v of [undefined, null, "", "  ", "Invented Seller", "seller", "seller@example.test.invalid", "other@example.test", 7, ["seller@example.test"], { x: "seller@example.test" }]) {
      assert.equal(isTheirDeal("seller@example.test", { [field]: v }), false, `${field} ${JSON.stringify(v)}`)
    }
    // A caller without an address owns nothing, least of all a deal without an owner.
    for (const who of ["", "  ", null, undefined]) for (const v of [undefined, "", "  "]) assert.equal(isTheirDeal(who, { [field]: v }), false)
  }
  assert.equal(isTheirDeal("seller@example.test", { assigned_to: "seller@example.test", owner: "seller@example.test", updated_by: "seller@example.test", email: "seller@example.test" }), false)
  assert.equal(isTheirDeal("seller@example.test", null), false)
  assert.deepEqual([isDealCreator("creator@example.test", DEAL), isDealCreator("assignee@example.test", DEAL)], [true, false])
})

test("the founder sees every deal; creator and assignee see theirs; only the founder and the creator give it away", () => {
  const answers = (may: typeof maySeeDeal, record: object | null) => [FOUNDER, CREATOR, ASSIGNEE, NEITHER, NOBODY].map((v) => may(v, record))
  assert.deepEqual(answers(maySeeDeal, DEAL), [true, true, true, false, false])
  assert.deepEqual(answers(mayGiveDeal, DEAL), [true, true, false, false, false])
  assert.deepEqual(answers(maySeeDeal, {}), [true, false, false, false, false])
  assert.deepEqual(answers(maySeeDeal, null), [false, false, false, false, false])
  assert.deepEqual(answers(mayGiveDeal, null), [false, false, false, false, false])
})

test("who is asking: the founder only through his guard, and his address opens nothing without it", () => {
  const session = (email: string, emailVerified = true): User => ({ email, name: "Invented", role: "crm_super_admin", emailVerified })
  assert.deepEqual(dealViewerOf(session("Founder@example.test")), FOUNDER)
  assert.deepEqual(dealViewerOf(session("founder@example.test", false)), NOBODY)
  assert.deepEqual(dealViewerOf(session("Seller@example.test")), at("seller"))
  assert.deepEqual(dealViewerOf(null), NOBODY)
  assert.deepEqual(dealViewerAt("founder.second@example.test", false), NOBODY)
  // An email: the reader is whoever holds the address it goes to.
  assert.deepEqual(dealReaderAt("founder.second@example.test"), { founder: true, address: "founder.second@example.test" })
  assert.deepEqual(dealReaderAt("seller@example.test"), at("seller"))
  assert.deepEqual(dealReaderAt(undefined), NOBODY)
  // With no founder configured, his address cannot be told from anyone's, so nobody owns a deal.
  for (const setting of ["", "not-an-address"]) {
    process.env.ADMIN_FOUNDER_EMAIL = setting
    for (const email of ["founder@example.test", "seller@example.test"]) {
      assert.deepEqual(dealViewerOf(session(email)), NOBODY)
      assert.deepEqual(dealReaderAt(email), NOBODY)
    }
  }
})

// ── The two addresses, as the store writes them ───────────────────────────────────────────────────────────────────

test("an assignee's name gives an address only when exactly one active roster record has it", () => {
  const roster = [
    { name: "Invented Seller", email: " Seller@Example.test ", isActive: true },
    { name: "Invented Twin", email: "twin.one@example.test" },
    { name: "invented  twin", email: "twin.two@example.test", isActive: true },
    { name: "Invented Gone", email: "gone@example.test", isActive: false },
    { name: "Invented Back", email: "back@example.test", isActive: true },
    { name: "Invented Back", email: "back.old@example.test", isActive: false },
    { name: "Invented Noaddress", isActive: true },
    { name: "Invented Shared", email: "shared@example.test" },
    { name: "Invented Other", email: "SHARED@example.test" },
    { email: "nameless@example.test" },
  ]
  for (const name of ["Invented Seller", " invented   SELLER "]) assert.equal(assigneeAddress(name, roster), "seller@example.test", name)
  assert.equal(assigneeAddress("Invented Back", roster), "back@example.test", "an inactive namesake does not count")
  for (const name of ["Invented Twin", "Invented Gone", "Invented Noaddress", "Invented Shared", "Invented Nobody", "seller@example.test", "Unassigned", "", "  ", "Team", null, undefined, 7, ["Invented Seller"]]) {
    assert.equal(assigneeAddress(name, roster), null, JSON.stringify(name))
  }
  assert.equal(assigneeAddress("Invented Seller", []), null)
  assert.deepEqual([assigneeKey("Unassigned"), assigneeKey(""), assigneeKey(null)], ["", "", ""], "nobody is one answer")
})

test("a write never carries either address, whole or by a path, nor a path under the assignee or the deal flag", () => {
  const kept = { title: "x", assigned_to: "Invented Seller", is_opportunity: true, "contacts.0": "y" }
  assert.deepEqual(withoutDealOwners({ ...kept, created_by: "a", "created_by.x": "a", assigned_to_key: "a", "assigned_to_key.x": "a", "assigned_to.x": "a", "is_opportunity.x": true }), kept)
  assert.deepEqual([" Seller@Example.test ", "", "  ", null].map(dealCreatorStamp), [{ created_by: "seller@example.test" }, {}, {}, {}])
})

test("an owner is a sign-in address or an agent's key, never both, and nothing else is one", () => {
  for (const [stored, owner, person] of [
    [" Creator@Example.test ", "creator@example.test", "creator@example.test"],
    [" Agent:Chief-of-Staff ", "agent:chief-of-staff", ""],
    ["agent:434-intake-qualification", "agent:434-intake-qualification", ""],
    // A sign-in address shaped like an agent's key is neither.
    ["agent:chief-of-staff@example.test", "", ""],
    ["chief-of-staff:agent@example.test", "", ""],
    ...["agent:", "agent: chief-of-staff", "agent:chief_of_staff", "agent:a:b", "chief-of-staff", "Invented Assignee", "a@b@example.test", "@example.test", "creator@", "", null, undefined, 7, ["creator@example.test"]].map((v) => [v, "", ""] as const),
  ] as const) {
    assert.deepEqual([ownerKey(stored), personKey(stored)], [owner, person], String(stored))
  }
})

test("an agent's own deal is the founder's and its assignee's, and no sign-in matches an agent", () => {
  const agents = { ...DEAL, created_by: "agent:chief-of-staff" }
  const both = { ...agents, assigned_to_key: "agent:chief-of-staff" }
  assert.deepEqual([FOUNDER, ASSIGNEE, CREATOR, NEITHER, NOBODY].map((v) => maySeeDeal(v, agents)), [true, true, false, false, false])
  assert.deepEqual([FOUNDER, ASSIGNEE].map((v) => mayGiveDeal(v, agents)), [true, false])
  for (const email of ["agent:chief-of-staff", " AGENT:chief-of-staff", "agent:chief-of-staff@example.test"]) {
    const session = { email, name: "Invented Agent", role: "crm_super_admin", emailVerified: true } as User
    for (const viewer of [dealViewerOf(session), dealViewerAt(email, false), dealReaderAt(email)]) assert.deepEqual(viewer, { founder: false, address: "" }, email)
    // Nor when what is stored is that very text.
    for (const deal of [both, { ...DEAL, created_by: email, assigned_to_key: email }]) {
      assert.deepEqual([isDealCreator(email, deal), isTheirDeal(email, deal), maySeeDeal(dealViewerOf(session), deal)], [false, false, false], email)
    }
    // And it is never stored as whoever signed in, or as the person behind a name.
    assert.deepEqual(dealCreatorStamp(email), {}, email)
    assert.equal(assigneeAddress("Invented Agent", [{ name: "Invented Agent", email, isActive: true }]), null, email)
  }
})

// ── What an answer holds ──────────────────────────────────────────────────────────────────────────────────────────

test("a deal is answered whole or not at all; an account always, with its amounts for the founder and its creator", () => {
  const bare = Object.fromEntries(Object.entries(ACCOUNT).filter(([key]) => key !== "monthly_retainer" && key !== "lifetime_value"))
  for (const viewer of [FOUNDER, CREATOR, ASSIGNEE]) {
    assert.deepEqual(clientForViewer(DEAL, viewer), DEAL)
    assert.notEqual(clientForViewer(DEAL, viewer), DEAL, "a copy: the record may be the cache's")
    assert.deepEqual(dealsForViewer([DEAL], viewer), [DEAL])
    assert.notEqual(dealsForViewer([DEAL], viewer)[0], DEAL)
  }
  for (const viewer of [NEITHER, NOBODY]) {
    assert.equal(clientForViewer(DEAL, viewer), null)
    assert.deepEqual(clientsForViewer([DEAL, ACCOUNT], viewer), [bare])
    assert.deepEqual(dealsForViewer([DEAL], viewer), [])
  }
  for (const viewer of [FOUNDER, CREATOR]) assert.deepEqual(clientForViewer(ACCOUNT, viewer), ACCOUNT)
  assert.deepEqual(clientForViewer(ACCOUNT, ASSIGNEE), bare, "an account's assignee is a name anyone may type")
  assert.deepEqual([FOUNDER, CREATOR, NOBODY].map(amountsScope), ["all", "own", "own"])
})

test("a pipeline column holds the reader's deals and their total", () => {
  const other = { ...DEAL, id: "o", created_by: "neither@example.test", assigned_to_key: undefined, value: 1000 } // canon: invented figure
  const column = Object.freeze({ stage: "proposal", totalValue: PITCH + 1000, opportunities: [DEAL, other] })
  const answer = (viewer: DealViewer) => pipelineForViewer([column], viewer).map((c) => [c.opportunities.map((o) => o.id), c.totalValue])
  assert.deepEqual(answer(FOUNDER), [[["d", "o"], PITCH + 1000]])
  assert.deepEqual(answer(ASSIGNEE), [[["d"], PITCH]])
  assert.deepEqual(answer(NEITHER), [[["o"], 1000]])
  assert.deepEqual(answer(NOBODY), [[[], 0]])
  assert.equal(column.opportunities.length, 2)
})

test("the analytics event that counts won deals is the founder's, and the totals lose exactly that row", () => {
  const events = Object.freeze({ data: [{ eventName: "sign_up", eventCount: 4 }, { eventName: "opportunity_won", eventCount: 2 }], totalEvents: 6, totalConversions: 0 })
  const wins = { data: [{ eventName: "sign_up", conversions: 4, totalRevenue: 7 }, { eventName: "opportunity_won", conversions: 2, totalRevenue: PITCH }], totalConversions: 6, totalRevenue: PITCH + 7 }
  assert.deepEqual(analyticsEventsForViewer(events, FOUNDER), events)
  assert.deepEqual(analyticsEventsForViewer(events, CREATOR), { data: [events.data[0]], totalEvents: 4, totalConversions: 0 })
  assert.deepEqual(analyticsEventsForViewer(wins, CREATOR), { data: [wins.data[0]], totalConversions: 4, totalRevenue: 7 })
  const plain = { data: [events.data[0]], totalEvents: 4, totalConversions: 0 }
  assert.deepEqual(analyticsEventsForViewer(plain, CREATOR), plain)
})

// ── What a save may change ────────────────────────────────────────────────────────────────────────────────────────

test("a deal's save: not found for others; the assignee edits it and may not hand it on; its creator may", () => {
  const edit = { title: "New", pitch_value: 1, disposition: "closed_won" } // canon: invented figure
  for (const viewer of [FOUNDER, CREATOR, ASSIGNEE]) {
    assert.deepEqual(clientSaveFor(edit, viewer, DEAL), { updates: edit })
    // The page sends the whole form. A field sent as it is stored is no attempt to change it.
    assert.deepEqual(clientSaveFor({ ...edit, is_opportunity: true, assigned_to: " invented  assignee " }, viewer, DEAL), { updates: edit })
  }
  for (const viewer of [NEITHER, NOBODY]) assert.deepEqual(clientSaveFor(edit, viewer, DEAL), { error: "Client not found", status: 404 })
  assert.deepEqual(clientSaveFor(edit, FOUNDER, null), { error: "Client not found", status: 404 })
  for (const change of [{ assigned_to: "Invented Neither" }, { assigned_to: "" }, { assigned_to: null }, { assigned_to: "Unassigned" }, { is_opportunity: false }, { is_opportunity: null }]) {
    const refused = clientSaveFor({ ...edit, ...change }, ASSIGNEE, DEAL)
    assert.ok("error" in refused && refused.status === 403, JSON.stringify(change))
    for (const viewer of [FOUNDER, CREATOR]) assert.deepEqual(clientSaveFor({ ...edit, ...change }, viewer, DEAL), { updates: { ...edit, ...change } })
  }
})

test("an account's save: anyone's, without its amounts; only the founder and its creator make it a deal", () => {
  const edit = { status: "active", assigned_to: "Invented Neither" }
  const amounts = { monthly_retainer: 0, lifetime_value: null, pitch_value: "", "pitch_value.x": 1, deal_value: 1, retainer: 1, "Monthly Retainer": 1, ltv: 1, "Lifetime Value": 1 }
  for (const viewer of [ASSIGNEE, NEITHER, NOBODY]) {
    assert.deepEqual(clientSaveFor({ ...edit, ...amounts, is_opportunity: false }, viewer, ACCOUNT), { updates: edit })
    const refused = clientSaveFor({ ...edit, is_opportunity: true }, viewer, ACCOUNT)
    assert.ok("error" in refused && refused.status === 403)
  }
  for (const viewer of [FOUNDER, CREATOR]) {
    assert.deepEqual(clientSaveFor({ ...edit, ...amounts, is_opportunity: true }, viewer, ACCOUNT), { updates: { ...edit, ...amounts, is_opportunity: true } })
  }
})

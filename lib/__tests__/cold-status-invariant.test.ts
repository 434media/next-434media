/**
 * Offline. CHK-16, the cold-status invariant (2026-12-09 independent review; H4, M11, M15):
 *
 *   No path (promote, merge, approve) can produce a warm lead or Person from a partner or prospected origin, or a
 *   United States country that was not read on the server.
 *
 * Cold is the record's `source` (`COLD_LEAD_SOURCES`: prospected, partner); the gate is the US allow-list in
 * lib/prospecting/scorer.ts, which fails closed (master 5.3). Each path below is driven through its own decision
 * code with every origin, and the route that uses it is read as committed, so a path that drops its check fails here.
 *
 * - Approve (M11): the request body's score, email and countries are never trusted; the person is re-read from Apollo
 *   (lib/prospecting/approve-candidate.ts), and only that record's country is stamped.
 * - Promote (H4): a partner list promotes only to a cold source (lib/promote-source.ts); a cold Person promotes to a
 *   lead with its own cold source (lib/core-model/firestore-store.ts).
 * - Merge (M15): merging a cold Person into a warm one leaves the kept Person cold, with the cold side's country and
 *   location, and the merge is one transaction (lib/core-model/service.ts mergePeople).
 * - Cold wins (founder ruling, 2026-12-09): a cold approve or promote that matches an existing warm lead by email makes
 *   that lead cold, with the arrival's own cold source, country and location (`coldWinsPatch` in
 *   lib/prospecting/scorer.ts, written in one transaction by `makeLeadCold` in lib/firestore-leads.ts). The warm side's
 *   country is never borrowed, so the US gate still fails closed, and the three fields are then locked.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { decideApproval } from "../prospecting/approve-candidate"
import type { ApolloPerson } from "../prospecting/apollo"
import { COLD_LEAD_SOURCES, coldGateEditRefusal, coldOutreachGateForLead, coldWinsPatch } from "../prospecting/scorer"
import { LEAD_SOURCES, resolvePromoteSource } from "../promote-source"
import { personColdGate } from "../core-model/cold-gate"
import { ensurePerson, mergePeople, type CoreStore } from "../core-model/service"
import { CORE_SOURCES, type CoreSource, type Person } from "../../types/core-model"
import { MemoryStore } from "./helpers/core-memory-store"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")
const AT = "2026-12-09T15:00:00.000Z"
const COLD = [...COLD_LEAD_SOURCES]

function apollo(overrides: Partial<ApolloPerson> = {}): ApolloPerson {
  return {
    id: "ap-1",
    first_name: "Ana",
    last_name: "Reyes",
    email: "ana@acme.test",
    title: "CEO",
    country: "United States",
    organization: { name: "Acme", country: "United States" } as ApolloPerson["organization"],
    ...overrides,
  }
}

const serverReads = (person: ApolloPerson | null, score = 80) => ({
  reads: [] as string[],
  readPerson(id: string) {
    this.reads.push(id)
    return Promise.resolve(person)
  },
  score: () => score,
})

// ── Approve (M11) ────────────────────────────────────────────────────────────────────────────────────────────────

test("M11: a forged body with a US country is refused when the Apollo record is outside the US", async () => {
  // The body claims the United States, an email and a high score; Apollo's own record says Mexico.
  const deps = serverReads(apollo({ country: "Mexico", organization: { name: "Acme", country: "Mexico" } as ApolloPerson["organization"] }))
  const d = await decideApproval({ personId: "ap-1" }, deps)
  assert.equal(d.kind, "skip")
  assert.deepEqual(deps.reads, ["ap-1"], "the person is re-read on the server")
})

test("M11: the stamped country is the server's, never the body's; a server record with no country is refused", async () => {
  const blank = await decideApproval({ personId: "ap-1" }, serverReads(apollo({ country: undefined, organization: { name: "Acme" } as ApolloPerson["organization"] })))
  assert.equal(blank.kind, "skip", "a blank server-side country fails closed")
  const ok = await decideApproval({ personId: "ap-1" }, serverReads(apollo()))
  assert.equal(ok.kind, "capture")
  if (ok.kind === "capture") assert.equal(ok.country, "US")
})

test("M11: score and email come from the server record", async () => {
  const excluded = await decideApproval({ personId: "ap-1" }, serverReads(apollo(), -1))
  assert.equal(excluded.kind, "skip", "a server-side -1 excludes, whatever the body's score")
  const noEmail = await decideApproval({ personId: "ap-1" }, serverReads(apollo({ email: undefined })))
  assert.equal(noEmail.kind, "skip", "a body email is not used when Apollo has none")
  const ok = await decideApproval({ personId: "ap-1" }, serverReads(apollo({ email: "Real@Acme.test" }), 72))
  assert.ok(ok.kind === "capture" && ok.email === "real@acme.test" && ok.score === 72)
  assert.equal((await decideApproval({ personId: "" }, serverReads(apollo()))).kind, "skip", "no id, no record, no approval")
  assert.equal((await decideApproval({ personId: "ap-1" }, serverReads(null))).kind, "skip", "no Apollo match, no approval")
})

test("M11: the approve route decides on the server's record and stamps only its country", () => {
  const route = src("app/api/admin/prospecting/approve/route.ts")
  assert.match(route, /decideApproval\(\s*\{ personId \}/, "only the person id from the body reaches the decision")
  assert.match(route, /readPerson:[\s\S]*?enrichPersonById\(/, "the record is read from Apollo")
  assert.match(route, /country: decision\.country,/)
  assert.match(route, /fitScore: decision\.score,/)
  const capture = route.slice(route.indexOf("captureLeadFromProspecting({"))
  assert.doesNotMatch(capture.slice(0, capture.indexOf("})")), /candidate\./, "nothing from the body is captured")
  // The approve path creates only prospected (cold) leads.
  const leads = src("lib/firestore-leads.ts")
  const fn = leads.slice(leads.indexOf("export async function captureLeadFromProspecting"))
  assert.match(fn.slice(0, fn.indexOf("\n}\n")), /source: "prospected"/)
})

// ── Promote (H4 and the core-model promote) ─────────────────────────────────────────────────────────────────────

test("promote: a partner list, with any override by any role, yields a cold lead or a refusal", () => {
  for (const fullAdmin of [true, false]) {
    for (const override of [undefined, null, "", ...LEAD_SOURCES, "cold-call"]) {
      const d = resolvePromoteSource("partner_list_members", override, fullAdmin)
      if ("error" in d) continue
      assert.ok(COLD_LEAD_SOURCES.has(d.source), `partner → ${String(override)} produced warm "${d.source}"`)
      const lead = { source: d.source, country: "MX", location: "Monterrey" }
      assert.equal(coldOutreachGateForLead(lead).allowed, false)
    }
  }
})

test("promote: a cold Person becomes a lead with its own cold source", () => {
  const store = src("lib/core-model/firestore-store.ts")
  const fn = store.slice(store.indexOf("function leadSourceOf"))
  assert.match(fn.slice(0, fn.indexOf("\n}\n")), /return person\.source === "google_contacts" \? "manual" : person\.source/)
  assert.ok(!COLD_LEAD_SOURCES.has("google_contacts"))
})

// ── Merge (M15) ──────────────────────────────────────────────────────────────────────────────────────────────────

async function person(store: MemoryStore, email: string, source: CoreSource, country?: string, location?: string): Promise<Person> {
  const { person } = await ensurePerson(store, { contact: { email, name: email }, source, at: AT })
  return store.updatePerson(person.id, { country, location })
}

test("M15: a merge never lowers coldness, whichever side is kept, for every pair of sources", async () => {
  for (const keepSource of CORE_SOURCES) {
    for (const absorbSource of CORE_SOURCES) {
      const store = new MemoryStore()
      const keep = await person(store, "keep@x.test", keepSource, "US", "Austin, TX")
      const absorb = await person(store, "absorb@y.test", absorbSource, "MX", "Monterrey")
      const kept = await mergePeople(store, keep.id, absorb.id, "founder@434media.com", true)
      const eitherCold = COLD_LEAD_SOURCES.has(keepSource) || COLD_LEAD_SOURCES.has(absorbSource)
      const label = `${keepSource} ← ${absorbSource}`
      assert.equal(COLD_LEAD_SOURCES.has(kept.source), eitherCold, `${label}: coldness changed`)
      if (!COLD_LEAD_SOURCES.has(keepSource) && COLD_LEAD_SOURCES.has(absorbSource)) {
        assert.equal(kept.source, absorbSource, `${label}: the cold source carries forward`)
        assert.equal(kept.country, "MX", `${label}: the cold side's country carries forward`)
        assert.equal(personColdGate(kept).allowed, false, `${label}: a non-US cold contact passed the gate after a merge`)
      }
      if (COLD_LEAD_SOURCES.has(keepSource)) assert.equal(kept.country, "US", `${label}: a cold kept Person keeps its own country`)
    }
  }
})

test("M15: a cold Person with no country merged into a warm US one does not inherit the US", async () => {
  for (const cold of COLD) {
    const store = new MemoryStore()
    const warm = await person(store, "warm@x.test", "web", "US", "Austin, TX")
    const prospect = await person(store, "cold@y.test", cold as CoreSource)
    const kept = await mergePeople(store, warm.id, prospect.id, "founder@434media.com", true)
    assert.equal(kept.source, cold)
    assert.equal(kept.country, undefined, "the warm side's US country is not borrowed")
    assert.equal(personColdGate(kept).allowed, false, "fails closed with no server-read country")
  }
})

test("M15: the merge reads, decides and writes in one transaction", async () => {
  const store = new MemoryStore()
  const warm = await person(store, "warm@x.test", "web", "US")
  const prospect = await person(store, "cold@y.test", "prospected", "MX")
  const direct: string[] = []
  const watched = new Proxy(store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver)
      if (typeof v !== "function") return v
      return (...args: unknown[]) => {
        direct.push(String(prop))
        return (v as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  }) as unknown as CoreStore
  await mergePeople(watched, warm.id, prospect.id, "founder@434media.com", true)
  assert.deepEqual(
    direct.filter((m) => ["updatePerson", "reassignEmails", "recordMerge"].includes(m)),
    [],
    "no merge write happens outside the transaction",
  )
  assert.deepEqual(direct.filter((m) => m === "mergePeopleAtomically"), ["mergePeopleAtomically"])
  assert.equal(store.people.get(prospect.id)?.merged_into, warm.id)
  assert.equal(store.merges.length, 1)

  const people = src("lib/firestore-people.ts")
  const fn = people.slice(people.indexOf("export async function mergePeopleAtomically"))
  const body = fn.slice(0, fn.indexOf("\n}\n"))
  assert.match(body, /db\.runTransaction\(/)
  for (const write of ["tx.update(keepRef", "tx.update(absorbRef", "tx.set(db.collection(EMAILS)", "tx.set(mergeRef"]) {
    assert.ok(body.includes(write), `the transaction writes ${write}`)
  }
  assert.match(src("lib/core-model/firestore-store.ts"), /mergePeopleAtomically: writes\(people\.mergePeopleAtomically\)/)
})

// ── Cold wins (founder ruling, 2026-12-09) ──────────────────────────────────────────────────────────────────────

const WARM = LEAD_SOURCES.filter((s) => !COLD_LEAD_SOURCES.has(s))

test("cold wins: a cold arrival makes a warm lead cold, with the arrival's own country and location", () => {
  for (const warm of WARM) {
    for (const cold of COLD) {
      const existing = { source: warm, country: "US", location: "Austin, TX" }
      const label = `${warm} met by ${cold}`

      // A server-read US arrival: the lead turns cold and passes the US gate.
      const us = coldWinsPatch(existing, { source: cold, country: "US", location: "San Antonio, TX" })
      assert.deepEqual(us, { source: cold, country: "US", location: "San Antonio, TX" }, label)
      const madeCold = { ...existing, ...us }
      assert.equal(COLD_LEAD_SOURCES.has(madeCold.source), true, `${label}: the lead stayed warm`)
      assert.equal(coldOutreachGateForLead(madeCold).allowed, true, label)

      // Once cold, the gate inputs are locked against edits, like on any cold lead.
      assert.ok(coldGateEditRefusal(madeCold, { source: warm }), `${label}: source unlocked`)
      assert.ok(coldGateEditRefusal(madeCold, { country: "MX" }), `${label}: country unlocked`)
      assert.ok(coldGateEditRefusal(madeCold, { location: "Monterrey" }), `${label}: location unlocked`)

      // An arrival with no country (an audience record) never borrows the warm side's US: the gate fails closed.
      const blank = coldWinsPatch(existing, { source: cold })
      assert.deepEqual(blank, { source: cold, country: null, location: null }, label)
      assert.equal(coldOutreachGateForLead({ ...existing, ...blank }).allowed, false, `${label}: a borrowed US passed`)

      // A non-US arrival is cold and blocked.
      const mx = coldWinsPatch(existing, { source: cold, country: "MX", location: "Monterrey" })
      assert.equal(coldOutreachGateForLead({ ...existing, ...mx }).allowed, false, `${label}: a non-US arrival passed`)
    }
  }
})

test("cold wins: a warm arrival changes nothing, and a lead already cold keeps its own locked inputs", () => {
  for (const warm of WARM) {
    for (const arriving of WARM) {
      assert.equal(coldWinsPatch({ source: warm, country: "US" }, { source: arriving, country: "MX" }), null)
    }
  }
  for (const cold of COLD) {
    for (const arriving of COLD) {
      const locked = { source: cold, country: "MX", location: "Monterrey" }
      assert.equal(coldWinsPatch(locked, { source: arriving, country: "US", location: "Austin, TX" }), null)
    }
  }
})

/** The body of `start` in `file`, to its closing brace at column 0. */
const fnBody = (file: string, start: string) => {
  const s = src(file)
  const from = s.indexOf(start)
  assert.ok(from >= 0, `${start} in ${file}`)
  return s.slice(from, s.indexOf("\n}\n", from))
}

/** The `if (existing) { … }` branch of a function body: from the test to the branch's first return. */
const existingBranch = (body: string, label: string) => {
  const from = body.indexOf("if (existing) {")
  assert.ok(from >= 0, `${label} has an existing-lead branch`)
  return body.slice(from, body.indexOf("return {", from))
}

test("cold wins: the approve capture makes a matched warm lead cold with the server-read country and location", () => {
  const branch = existingBranch(fnBody("lib/firestore-leads.ts", "export async function captureLeadFromProspecting"), "approve")
  assert.match(branch, /makeLeadCold\(existing\.id, \{ source: "prospected", country: input\.country, location \}/)
})

test("cold wins: the partner-list capture makes a matched warm lead cold", () => {
  const branch = existingBranch(fnBody("lib/firestore-leads.ts", "export async function captureLeadFromPartnerList"), "partner capture")
  assert.match(branch, /makeLeadCold\(existing\.id, \{ source: "partner" \}/)
})

test("cold wins: every promote from an audience list makes a matched warm lead cold when it promotes as a cold source", () => {
  const route = "app/api/admin/leads/promote-from-audience/route.ts"
  for (const fn of ["promoteFromPartnerListMember", "promoteFromEventRegistration", "promoteFromEmailSignup", "promoteFromContactForm"]) {
    const branch = existingBranch(fnBody(route, `async function ${fn}(`), fn)
    assert.match(branch, /makeLeadCold\(existing\.id, \{ source \}, actorEmail\)/, `${fn} links a warm lead without making it cold`)
  }
})

test("cold wins: a cold Person's promote makes a matched warm lead cold with the Person's own gate inputs", () => {
  const body = fnBody("lib/core-model/firestore-store.ts", "export const firestoreLeadPath")
  const from = body.indexOf("const existing = await findLeadByEmail(email)")
  assert.ok(from >= 0)
  const branch = body.slice(from, body.indexOf("return { leadId: existing.id, created: false }", from))
  assert.match(branch, /makeLeadCold\(existing\.id, \{ source: leadSourceOf\(person\), country: person\.country, location: person\.location \}\)/)
})

test("cold wins: makeLeadCold decides on its own transaction's read and writes the gate inputs in it", () => {
  const body = fnBody("lib/firestore-leads.ts", "export async function makeLeadCold")
  assert.match(body, /if \(!COLD_LEAD_SOURCES\.has\(arrival\.source\)\) return false/, "a warm arrival reads and writes nothing")
  assert.match(body, /db\.runTransaction\(/)
  assert.match(body, /tx\.get\(ref\)/)
  assert.match(body, /coldWinsPatch\(current, arrival\)/, "the decision is made on the transaction's read")
  assert.match(body, /tx\.update\(ref, \{ \.\.\.patch,/, "source, country and location are written in the transaction")
})

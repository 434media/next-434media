/**
 * Offline. read_brand_profile on the 434 connector (lib/connector-434/brand-profile.ts; founder, 2026-12-04): offered
 * only with the brand-content-production skill's tool, the current published version only, validated, read only, a
 * client brand to the owner alone. Runs on the invented fixture (lib/__tests__/fixtures/brand-profile.fixture.json),
 * never a real profile. No network, no Firestore.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { CONTEXT_TOOL, OWNER_READ_TOOLS, connectorToolsFor, type Caller434 } from "../connector-434/tools"
import { catalogSkills, servableSkills, skillToolName } from "../connector-434/skills"
import { BRAND_PROFILE_SKILL, BRAND_PROFILE_TOOL, READ_BRAND_PROFILE, brandProfileRead } from "../connector-434/brand-profile"
import type { ProfileVersion } from "../content-pipeline/profile-store"

const fixture = JSON.parse(readFileSync("lib/__tests__/fixtures/brand-profile.fixture.json", "utf8")) as { profile: Record<string, unknown> }
const ID = fixture.profile.id as string

const published = (profile: Record<string, unknown> = fixture.profile): ProfileVersion => ({
  version_id: `${ID}@v3`,
  brand_id: ID,
  n: 3,
  profile: profile as never,
  examples: { approved: [{ text: "an approved example" }], rejected: [] },
  template_map: { instagram: { feed: {}, reels: {} }, facebook: { feed: {}, reels: {} } } as never,
  profile_sha256: "0123456789abcdef",
  published_by: "someone@example.com",
  published_at: "2026-12-04T00:00:00.000Z",
  restored_from: null,
})
const owned = { brand_type: "owned" as const, published: published() }

test("read_brand_profile is offered only with the brand-content-production skill's tool", () => {
  const base: Caller434 = { email: "a@example.com", role: "full_admin", skills: [] }
  const catalog = catalogSkills(JSON.stringify({ skills: {
    [BRAND_PROFILE_SKILL]: { version: "1.0.3", status: "active", data_class: "brand", exam: { status: "none" }, executors: { "skills-api": `03 Skills/${BRAND_PROFILE_SKILL}/` } },
    "brand-book-share": { version: "1.0.1", status: "active", data_class: "personal", exam: { status: "passed" }, executors: { "skills-api": "03 Skills/brand-book-share/" } },
  } }))
  // No exam: the owner is served the skill; nobody else is, so nobody else gets the profile tool.
  const forOwner = servableSkills(catalog, new Set(), true)
  const owner = connectorToolsFor({ ...base, owner: true, client: "claude", skills: [BRAND_PROFILE_SKILL, "brand-book-share"] }, forOwner).map((t) => t.name)
  assert.deepEqual(owner, [CONTEXT_TOOL.name, ...OWNER_READ_TOOLS.map((t) => t.name), skillToolName(BRAND_PROFILE_SKILL), skillToolName("brand-book-share"), "read_skill_file", READ_BRAND_PROFILE])
  const forOthers = servableSkills(catalog, new Set(["brand-book-share", BRAND_PROFILE_SKILL]))
  assert.ok(!connectorToolsFor({ ...base, skills: [BRAND_PROFILE_SKILL, "brand-book-share"] }, forOthers).some((t) => t.name === READ_BRAND_PROFILE))
  // Another skill alone does not bring it.
  assert.ok(!connectorToolsFor({ ...base, owner: true, skills: ["brand-book-share"] }, forOwner).some((t) => t.name === READ_BRAND_PROFILE))
  assert.equal(BRAND_PROFILE_TOOL.readOnly, true)
  assert.equal(BRAND_PROFILE_TOOL.class, "read")
})

test("it returns the current published version, validated, without examples, publisher or brand book", () => {
  const r = brandProfileRead(ID, owned, { owner: true })
  assert.ok(r.ok)
  if (!r.ok) return
  assert.equal(r.payload.version_id, `${ID}@v3`)
  assert.equal(r.payload.profile_version, fixture.profile.profileVersion)
  assert.equal(r.payload.rules_version, fixture.profile.rulesVersion)
  assert.deepEqual(Object.keys(r.payload).sort(), ["brand_id", "brand_type", "profile", "profile_sha256", "profile_version", "published_at", "rules_version", "template_map", "version_id"])
  const text = JSON.stringify(r.payload)
  assert.ok(!text.includes("someone@example.com"), "who published it is not returned")
  assert.ok(!text.includes("an approved example"), "the worked examples are not returned")
  assert.ok(!("visual" in (r.payload.profile as object)), "the brand book comes only with include_look")
})

test("include_look adds the brand book, or says why it cannot", () => {
  const r = brandProfileRead(ID, owned, { owner: true, includeLook: true })
  assert.ok(r.ok && "look" in r.payload)
  if (r.ok) assert.ok(typeof (r.payload.look as { unavailable?: string }).unavailable === "string", "the fixture has no brand book")
})

test("it refuses a bad id, an unpublished brand, an invalid profile and, for anyone but the owner, a client brand", () => {
  for (const id of ["", "Milcity", "../x", "a".repeat(40)]) assert.deepEqual(brandProfileRead(id, owned, { owner: true }), { ok: false, code: "bad-id", message: "A brand id is lowercase letters, digits and hyphens, e.g. milcity." })
  assert.equal((brandProfileRead(ID, null, { owner: true }) as { code: string }).code, "not-published")
  assert.equal((brandProfileRead(ID, { brand_type: "owned", published: null }, { owner: true }) as { code: string }).code, "not-published")
  assert.equal((brandProfileRead(ID, { brand_type: "owned", published: published({ ...fixture.profile, editorial: "" }) }, { owner: true }) as { code: string }).code, "invalid")
  assert.equal((brandProfileRead("other-brand", owned, { owner: true }) as { code: string }).code, "invalid", "a profile whose id is not the brand's is refused")
  const client = { brand_type: "client" as const, published: published() }
  assert.equal((brandProfileRead(ID, client, { owner: false }) as { code: string }).code, "client-brand")
  assert.ok(brandProfileRead(ID, client, { owner: true }).ok)
})

test("the route reads only: no draft, version list or write reaches read_brand_profile", () => {
  const route = readFileSync("app/api/434/mcp/route.ts", "utf8")
  const fn = route.slice(route.indexOf("async function brandProfileTool"), route.indexOf("/**", route.indexOf("async function brandProfileTool")))
  assert.ok(fn.includes("firestoreBrandProfiles().get("))
  for (const banned of ["saveDraft(", ".publish(", ".restore(", ".versions(", "versionsAfter(", ".set(", ".update(", ".draft"]) assert.ok(!fn.includes(banned), banned)
  const mod = readFileSync("lib/connector-434/brand-profile.ts", "utf8")
  assert.ok(!/import .*firestore/.test(mod), "the module is pure")
})

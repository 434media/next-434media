/**
 * The canon check (scripts/canon/check.ts, V1 item 2): a single-source value outside its owner fails. Invented values
 * for the rules; the real owners only to show the check can still read them.
 *
 * Business content (TSK-130): every figure below is invented, none ends in two zeros as every gate, rate and cost in
 * the seed does, and each line that holds one says so with the acknowledgement the rule reads (this file's own lines
 * are added lines too). Strings the rule must catch are built without it.
 * Run: tsx --test lib/__tests__/canon-check.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, copyFileSync, realpathSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  findCanon, listIn, readCanon, OWNERS, type Canon,
  addedLines, findBusinessContent, moneyShaped, scanBusiness, BUSINESS_RULE, MONEY_FORMS,
} from "../../scripts/canon/check"

const canon: Canon = {
  excludedCountries: ["atlantis", "lemuria", "mu", "hyperborea", "thule"],
  excludedCodes: ["QA1", "QB1", "QC1", "QD1", "QE1", "QF1", "QG1"].map((c) => c.slice(0, 2)),
  mailchimpTags: ["brand:acme", "source:newsletter", "status:prospect"],
  roster: ["Alpha Media", "Beta Boxing", "Gamma Canvas", "Delta"],
}
const rules = (path: string, text: string) => findCanon(path, text, canon).map((f) => f.rule)

test("a jurisdiction list declared or re-listed outside its owner fails", () => {
  assert.deepEqual(rules("lib/x.ts", "export const EXCLUDED_COUNTRIES = new Set(['x'])"), ["jurisdiction list declared outside its owner"])
  assert.deepEqual(rules("lib/x.ts", `const blocked = [\n"atlantis",\n"lemuria",\n"mu",\n"thule"]`), ["excluded countries re-listed"])
  assert.deepEqual(rules("lib/x.ts", `["QA","QB","QC","QD","QE","QF"]`), ["excluded countries re-listed"])
  // Three names, a mention in prose, an import, and the owner itself pass.
  assert.deepEqual(rules("lib/x.ts", `["atlantis","lemuria","mu"]`), [])
  assert.deepEqual(rules("lib/x.ts", "import { EXCLUDED_COUNTRIES } from './scorer'; EXCLUDED_COUNTRIES.has(c)"), [])
  assert.deepEqual(rules(OWNERS.jurisdiction, `export const EXCLUDED_COUNTRIES = new Set(["atlantis","lemuria","mu","thule"])`), [])
  // The prompt inputs CLAUDE.md names may state the jurisdictions in words for the model.
  assert.deepEqual(rules("lib/prospecting/translator.ts", `"atlantis" "lemuria" "mu" "thule"`), [])
})

test("a Mailchimp tag written by hand fails; the builders, event tags and other taxonomies pass", () => {
  assert.deepEqual(rules("lib/x.ts", `t.includes("brand:acme")`), ["Mailchimp tag written by hand"])
  assert.deepEqual(rules("lib/x.ts", "tags: [`status:prospect`]"), ["Mailchimp tag written by hand"])
  assert.deepEqual(rules("lib/x.ts", `brandTag("acme"); t.includes("event:anything"); "source:form"; "brand:acme-two"`), [])
  assert.deepEqual(rules(OWNERS.mailchimp, `"brand:acme"`), [])
})

test("a second brand roster fails; a brand named alone passes", () => {
  assert.deepEqual(rules("components/x.tsx", `const ORDER = ["Alpha Media", "Beta Boxing",\n "Gamma Canvas"]`), ["brand roster re-listed"])
  assert.deepEqual(rules("components/x.tsx", `<h1>Alpha Media</h1> {brand === "Beta Boxing" && "Gamma Canvas"}`), [], "display text and two comparisons")
  assert.deepEqual(rules("components/x.tsx", `if (brand === "Alpha Media") label = "Beta Boxing"`), [])
  assert.deepEqual(rules(OWNERS.roster, `["Alpha Media","Beta Boxing","Gamma Canvas"]`), [])
})

test("listIn reads a Set or an array, ignores comments, and fails loudly when the owner changed shape", () => {
  assert.deepEqual(listIn(`export const X: Set<string> = new Set([\n // a "comment"\n "a", "b",\n])`, "X"), ["a", "b"])
  assert.deepEqual(listIn(`export const Y = ["c"] as const`, "Y"), ["c"])
  assert.throws(() => listIn("export const Z = 1", "W"), /not found in its owner/)
})

test("the real owners still parse, so the check is not silently checking nothing", () => {
  const real = readCanon(join(__dirname, "../.."))
  assert.ok(real.excludedCountries.length >= 10)
  assert.ok(real.excludedCodes.length >= 10)
  assert.ok(real.mailchimpTags.some((t) => t.startsWith("brand:")) && real.mailchimpTags.some((t) => t.startsWith("source:")))
  assert.ok(real.roster.length >= 3)
})

// ── Business content (TSK-130) ─────────────────────────────────────────────────────────────────────────────────────

/** One line per written form of check_public_exposure.py's patterns(), each beside a money-context word. */
const FORMS = [
  "const gate = 7351234", //                    canon: invented figure (minor units)
  'price: "$7351"', //                           canon: invented figure (dollars)
  'note: "$73,512 a year"', //                   canon: invented figure (dollars, grouped)
  'amount: "USD 73,512.00"', //                  canon: invented figure (currency, with cents)
  'floor: "73,512 dollars"', //                  canon: invented figure (currency after)
  "threshold 1,234,567 rows", //                 canon: invented figure (grouped, no sign)
  'rate: "61.3k"', //                            canon: invented figure (thousands, k)
  'cost_basis: "$4.37M"', //                     canon: invented figure (millions)
]
const hits = (path: string, lines: string[], added = lines.map((_, i) => i + 1)) =>
  findBusinessContent(path, lines, added).map((f) => `${f.path}:${f.line}`)

test("business content: every written form is caught on an added line in a money context", () => {
  for (const line of FORMS) assert.ok(moneyShaped(line), `not caught: form ${FORMS.indexOf(line)}`)
  // Each form regex catches its own line (so a form that stops matching fails by name).
  FORMS.forEach((line, i) => assert.ok(MONEY_FORMS[i].test(line.replace(/\$\{/g, "{")), `form ${i} regex`))
  assert.deepEqual(hits("lib/x.ts", FORMS), FORMS.map((_, i) => `lib/x.ts:${i + 1}`))
})

test("business content: no money context, a template literal, a short number or a near miss passes", () => {
  assert.equal(moneyShaped("const timeoutMs = 7351234"), false) //            canon: invented figure (no context word)
  assert.equal(moneyShaped("`${count} of 73,512 rows`"), false) //           canon: invented figure (${ is code)
  assert.equal(moneyShaped('price: "$735"'), false, "three figures") //      canon: invented figure
  assert.equal(moneyShaped('rate: "73,5121"'), false, "not a grouping") //   canon: invented figure
  assert.equal(moneyShaped("version 2.0.34, released"), false)
})

test("business content: only added lines are read, and the acknowledgement clears its own line and the next", () => {
  const figure = FORMS[1]
  const ack = "// canon: " + "public figure"
  assert.deepEqual(hits("lib/x.ts", ["a", figure, "b"], [1, 3]), [], "the figure's line was not added")
  assert.deepEqual(hits("lib/x.ts", [`${figure} ${ack}`]), [], "same line")
  assert.deepEqual(hits("lib/x.ts", [ack, figure]), [], "line above")
  assert.deepEqual(hits("lib/x.ts", [ack, "x", figure]), ["lib/x.ts:3"], "two lines above does not count")
  assert.deepEqual(hits("lib/x.ts", ["// canon: " + "invented figure", figure]), [], "a test's invented figure")
  assert.deepEqual(hits("lib/x.ts", ["// canon: public", figure]), ["lib/x.ts:2"], "the kind must be named")
})

test("business content: a finding names the rule, never the text; exempt files are not read", () => {
  const [f] = findBusinessContent("docs/x.md", [FORMS[2]], [1])
  assert.equal(f.value, BUSINESS_RULE)
  assert.ok(!JSON.stringify(f).includes("73"), "no digit of the figure in the finding")
  for (const p of ["pnpm-lock.yaml", "lib/work-records.ts", "lib/master-manifest.json", "scripts/content-replay/results/r.json"]) {
    assert.deepEqual(hits(p, [FORMS[2]]), [], p)
  }
  assert.deepEqual(hits("lib/__tests__/x.test.ts", [FORMS[2]]), ["lib/__tests__/x.test.ts:1"], "tests are read")
})

test("business content: added line numbers come from git diff -U0 hunks", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts",
    "@@ -1,0 +2,3 @@", "+x", "+y", "+z",
    "@@ -9 +12 @@", "-old", "+new",
    "@@ -20,2 +23,0 @@", "-gone", "-gone",
    "diff --git a/gone.ts b/gone.ts", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
    'diff --git "a/sp ace.md" "b/sp ace.md"', '--- "a/sp ace.md"', '+++ "b/sp ace.md"', "@@ -0,0 +1 @@", "+x",
  ].join("\n")
  const got = addedLines(diff)
  assert.deepEqual(got.get("a.ts"), [2, 3, 4, 12])
  assert.equal(got.has("gone.ts"), false)
  assert.deepEqual(got.get("sp ace.md"), [1])
})

/** A throwaway repository holding the canon check's owners, so the check runs as verify runs it. */
function fixtureRepo(): string {
  const root = join(__dirname, "../..")
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "canon-business-"))) // check.ts runs main() only when argv[1] is its real path
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" })
  git("init", "-q")
  for (const f of ["scripts/canon/check.ts", "scripts/canon/baseline.json", OWNERS.jurisdiction, OWNERS.mailchimp, OWNERS.roster]) {
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    copyFileSync(join(root, f), join(dir, f))
  }
  writeFileSync(join(dir, "scripts/canon/baseline.json"), "[]\n")
  writeFileSync(join(dir, "notes.md"), "start\n")
  git("add", "-A")
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--no-verify", "-m", "base")
  return dir
}

test("business content: the check run as verify runs it prints path and line only, and fails closed", () => {
  const dir = fixtureRepo()
  try {
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim()
    writeFileSync(join(dir, "notes.md"), ["start", FORMS[2], "// canon: " + "public figure", FORMS[3], ""].join("\n"))
    assert.deepEqual(scanBusiness(dir, base).map((f) => `${f.path}:${f.line}`), ["notes.md:2"])
    assert.throws(() => scanBusiness(dir, "no-such-commit"), /is not a commit here/)
    const run = (args: string[]) =>
      spawnSync(process.execPath, [...process.execArgv, join(dir, "scripts/canon/check.ts"), ...args], { cwd: dir, encoding: "utf8" })
    const r = run(["--since", base])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /^ {2}notes\.md:2 {2}business content$/m)
    assert.ok(!(r.stdout + r.stderr).includes("73,512"), "the figure is not printed")
    assert.notEqual(run(["--since", "no-such-commit"]).status, 0, "an unknown base fails")
    writeFileSync(join(dir, "notes.md"), "start\nplain words\n")
    assert.equal(run(["--since", base]).status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

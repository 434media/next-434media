/**
 * The canon check (434 build sequence V1 item 2): fails when a single-source value appears outside the file that owns
 * it. Runs in `verify` on every pull request.
 *
 *   tsx scripts/canon/check.ts               scan every tracked text file; exit 1 on a finding not in the baseline
 *   tsx scripts/canon/check.ts --baseline    also print each finding as a baseline entry, for review
 *   tsx scripts/canon/check.ts --since <rev> business content on the lines added since <rev> (verify passes the base)
 *
 * The values are read from their owners at run time, so this check restates none of them:
 * - jurisdiction (CLAUDE.md, "Jurisdiction policy is one allow-list"): lib/prospecting/scorer.ts owns the cold-outreach
 *   allow-list, the cold lead sources, and EXCLUDED_COUNTRIES / EXCLUDED_COUNTRY_CODES. Another file that declares one
 *   of them, or lists four or more of the excluded countries, or six or more of their codes, is re-listing the policy.
 *   The prompt inputs CLAUDE.md names (the translator's prompt, icp-base.md) are the documented exceptions.
 * - Mailchimp tags (CLAUDE.md, "Mailchimp tags are code-owned"): lib/mailchimp-tags.ts owns the taxonomy. A string
 *   literal that is one of its fixed tags (brand:, source:, status:) anywhere else is a tag written by hand instead of
 *   through brandTag / sourceTag / statusTag. Event tags are open-ended by design and are not checked.
 * - the brand roster (CLAUDE.md, "Brands"): components/crm/types.ts owns BRANDS. Another list naming three or more of
 *   its brands is a second roster. A brand name on its own (display text) is fine.
 * - business content (TSK-130): a money-shaped figure on a line the change adds. Its owners are private, so this rule
 *   knows shapes, not values; see BUSINESS_RULE below. Unlike the rules above it reads tests too, and it has no
 *   baseline.
 *
 * Tests are not scanned: a test states values to check them. Findings already in the tree when the check arrived are
 * in scripts/canon/baseline.json, each with a reason, so they are visible and decided once; a new one fails.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

export interface CanonFinding { path: string; line: number; rule: string; value: string }
export interface BaselineEntry { path: string; rule: string; value: string; reason: string }
export interface Canon {
  excludedCountries: string[]
  excludedCodes: string[]
  mailchimpTags: string[]
  roster: string[]
}

export const OWNERS = {
  jurisdiction: "lib/prospecting/scorer.ts",
  mailchimp: "lib/mailchimp-tags.ts",
  roster: "components/crm/types.ts",
} as const
/** Files CLAUDE.md names as inputs the code runs on, which may state the jurisdictions in words for a model. */
const JURISDICTION_EXCEPTIONS = new Set(["lib/prospecting/translator.ts", "lib/prospecting/icp-base.md", "CLAUDE.md", "AGENTS.md"])
const DECLARATIONS = ["EXCLUDED_COUNTRIES", "EXCLUDED_COUNTRY_CODES", "COLD_OUTREACH_ALLOWED_COUNTRY", "COLD_LEAD_SOURCES"]
const SCANNED = /\.(ts|tsx|js|jsx|mjs|cjs|py|md|mdx|json|ya?ml)$/
const SKIPPED = [/^lib\/__tests__\//, /\.test\.(ts|tsx|mjs)$/, /^pnpm-lock\.yaml$/, /^scripts\/canon\//, /^docs\/archive\//]

/** The string members of `const NAME ... = new Set([...])` or `= [...]` in an owner's source. */
export function listIn(source: string, name: string): string[] {
  const m = new RegExp(`\\b${name}\\b[^=]*=\\s*(?:new Set\\(\\s*)?\\[([\\s\\S]*?)\\]`).exec(source)
  if (!m) throw new Error(`canon check: ${name} not found in its owner; the owner moved or changed shape`)
  return [...m[1].replace(/\/\/[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((x) => x[1])
}

export function readCanon(root: string): Canon {
  const read = (p: string) => readFileSync(join(root, p), "utf8")
  const jur = read(OWNERS.jurisdiction)
  const mc = read(OWNERS.mailchimp)
  const tags = [
    ...listIn(mc, "BRANDS").map((v) => `brand:${v}`),
    ...listIn(mc, "SOURCES").map((v) => `source:${v}`),
    ...listIn(mc, "STATUSES").map((v) => `status:${v}`),
  ]
  return {
    excludedCountries: listIn(jur, "EXCLUDED_COUNTRIES"),
    excludedCodes: listIn(jur, "EXCLUDED_COUNTRY_CODES"),
    mailchimpTags: tags,
    roster: listIn(read(OWNERS.roster), "BRANDS"),
  }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const quoted = (v: string, flags = "") => new RegExp(`["'\`]${esc(v)}["'\`]`, flags)

export function findCanon(path: string, text: string, canon: Canon): CanonFinding[] {
  const out: CanonFinding[] = []
  const lines = text.split("\n")
  const window = (i: number, n: number) => lines.slice(i, i + n).join(" ")

  if (path !== OWNERS.jurisdiction) {
    lines.forEach((l, i) => {
      for (const d of DECLARATIONS) if (new RegExp(`\\b(?:const|let|var)\\s+${d}\\b|\\b${d}\\s*=\\s*(?:new|\\[)`).test(l)) out.push({ path, line: i + 1, rule: "jurisdiction list declared outside its owner", value: d })
    })
    if (!JURISDICTION_EXCEPTIONS.has(path)) {
      // A list spans a few lines; one finding per file is enough to send someone to the owner.
      for (let i = 0; i < lines.length; i++) {
        const w = window(i, 8)
        const names = canon.excludedCountries.filter((c) => quoted(c, "i").test(w)).length
        const codes = canon.excludedCodes.filter((c) => quoted(c).test(w)).length
        if (names >= 4 || codes >= 6) { out.push({ path, line: i + 1, rule: "excluded countries re-listed", value: `${names} names, ${codes} codes` }); break }
      }
    }
  }
  if (path !== OWNERS.mailchimp) {
    lines.forEach((l, i) => {
      for (const t of canon.mailchimpTags) if (quoted(t).test(l)) out.push({ path, line: i + 1, rule: "Mailchimp tag written by hand", value: t })
    })
  }
  if (path !== OWNERS.roster) {
    for (let i = 0; i < lines.length; i++) {
      const w = window(i, 3)
      const named = canon.roster.filter((b) => quoted(b).test(w))
      if (named.length >= 3) { out.push({ path, line: i + 1, rule: "brand roster re-listed", value: `${named.length} roster brands` }); break }
    }
  }
  return out
}

export function scan(root: string): CanonFinding[] {
  const canon = readCanon(root)
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }).split("\0").filter(Boolean)
  const out: CanonFinding[] = []
  for (const path of files) {
    if (!SCANNED.test(path) || SKIPPED.some((re) => re.test(path))) continue
    const full = join(root, path)
    try { if (!statSync(full).isFile() || statSync(full).size > 5 << 20) continue } catch { continue }
    out.push(...findCanon(path, readFileSync(full, "utf8"), canon))
  }
  return out
}

export const baselineKey = (f: { path: string; rule: string; value: string }) => `${f.path}|${f.rule}|${f.value}`

/*
 * Business content (TSK-130, option B; founder, 2026-12-18: "go with B, no secret").
 *
 * This repository is public. 434's gates, rates, internal costs and bands are not quotable (master 6.1, 6.2) and live
 * in the private context repository. The exact check, 434-context's check_public_exposure.py, compares the tree with
 * those figures; it runs before each push (.githooks/pre-push) and daily on main, never here, because CI in a public
 * repository could only compare against the figures by publishing them (register IMP-33).
 *
 * What CI can do without them is notice the shape. This rule ports the written forms of that check's patterns() (a
 * dollar sign or USD before a four-figure sum, USD or "dollars" after one, a grouped number, a k or M suffix, a bare
 * minor-unit integer), with any digits in place of a figure, and its money-context rule: a form counts only on a line
 * that also says amount, currency, rate, gate, floor, price and the like. It reads the lines a change adds and nothing
 * else, so what was already in the tree is the exact check's business.
 *
 * A hit prints path and line only. Clearing it never restates a figure: when the figure is public (a published budget
 * band, a price on the site) or made up (a test), the writer says so on the line itself, or on the line above, with
 * `canon: public figure` or `canon: invented figure` in a comment. The code owner reviews that claim, and the exact
 * check still runs on it. There is no baseline for this rule: an entry would have to name the figure, or would mark
 * which public line matches a protected one.
 */
export const BUSINESS_RULE = "business content"
/**
 * Ported from check_public_exposure.py's MONEY_CONTEXT, unchanged. One difference in use: a template literal's `${` is
 * code, not a dollar sign, so it is taken out of the line before this is tested (moneyShaped). The Python check pairs
 * the context with a known figure, so there `${` costs nothing; here, with any digits, it made most TypeScript lines
 * money-shaped.
 */
export const MONEY_CONTEXT = /amount|currency|usd|\$|cost_basis|rate|gate|floor|minimum|anchor|quotable|threshold|price|pricing/i
const SUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d{4,})(?:\.00)?(?![\d,])(?!\.\d)` // four figures and up, grouped or not
/** patterns()'s written forms with the figure's digits generalized. Each needs MONEY_CONTEXT on the same line. */
export const MONEY_FORMS: RegExp[] = [
  /\b\d{5,}\b/, //                                                     minor units (amount_minor)
  /\$\s?\d{4,}\b/, //                                                  dollars
  /\$\d{1,3}(?:,\d{3})+/, //                                           dollars, grouped
  new RegExp(String.raw`(?:US\$|\$|\bUSD)\s?` + SUM), //              currency, with or without cents
  new RegExp(String.raw`(?<![\d,.])` + SUM + String.raw`\s?(?:USD|dollars)\b`), // currency after
  new RegExp(String.raw`(?<![\d,.])\d{1,3}(?:,\d{3})+(?:\.00)?(?![\d,])(?!\.\d)`), // grouped, no currency sign
  /(?<![\d,.])(?:US\$|\$|\bUSD\s?)?\d{1,3}(?:\.\d)?\s?[kK]\b/, //      thousands, k
  /(?<![\d,.])(?:US\$|\$|\bUSD\s?)?\d{1,4}(?:\.\d{1,2})?\s?(?:MM|M|mil|million)\b/, // millions
]
/** The acknowledgement, on the line or the line above. It names a kind, never the figure. */
export const ACKNOWLEDGED = /canon:\s*(?:public|invented) figure/i
/**
 * Files this rule does not read, each with its reason. Binary files carry no added lines in a diff. The exact check
 * (pre-push and daily) still reads every one of them.
 * - The lockfile: package versions and integrity hashes.
 * - Files generated from the master by 434-context's emitters: they are never hand-edited, so no acknowledgement can be
 *   added, and the emitters publish an allowlist of public fields (next-434media CLAUDE.md, "Generated from the master").
 * - The content-replay captures (BUSINESS_EXEMPT_PREFIXES): public news pages fetched for MilCityUSA and the pipeline's
 *   drafts about them. Their figures are other organizations' published contract values, they are JSON (no comment can
 *   carry an acknowledgement), and they were three quarters of this rule's hits when it was replayed over the last 150
 *   merges to main (2026-12-18).
 */
export const BUSINESS_EXEMPT = new Set([
  "pnpm-lock.yaml",
  "lib/work-records.ts",
  "lib/brand-records.ts",
  "lib/commercial-models.ts",
  "lib/work-sections.ts",
  "lib/work-media.ts",
  "lib/master-manifest.json",
])
export const BUSINESS_EXEMPT_PREFIXES = ["scripts/content-replay/pages/", "scripts/content-replay/results/", "scripts/content-replay/stories.json"]
const exempt = (path: string) => BUSINESS_EXEMPT.has(path) || BUSINESS_EXEMPT_PREFIXES.some((p) => path.startsWith(p))

/** True when the line holds a money-shaped form in a money context. */
export function moneyShaped(line: string): boolean {
  const l = line.replace(/\$\{/g, "{")
  return MONEY_CONTEXT.test(l) && MONEY_FORMS.some((re) => re.test(l))
}

/**
 * The business-content findings for one file: `lines` is the file as it is after the change, `added` the 1-based
 * numbers of the lines the change adds. The finding's value is the rule's name, never the text.
 */
export function findBusinessContent(path: string, lines: string[], added: Iterable<number>): CanonFinding[] {
  if (exempt(path)) return []
  const out: CanonFinding[] = []
  for (const n of added) {
    const line = lines[n - 1]
    if (line === undefined || !moneyShaped(line)) continue
    if (ACKNOWLEDGED.test(line) || (n >= 2 && ACKNOWLEDGED.test(lines[n - 2]))) continue
    out.push({ path, line: n, rule: BUSINESS_RULE, value: BUSINESS_RULE })
  }
  return out
}

/** The 1-based numbers of the lines `git diff -U0` adds, per file, from its output. */
export function addedLines(diff: string): Map<string, number[]> {
  const out = new Map<string, number[]>()
  let current: number[] | null = null
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      const raw = l.slice(4)
      if (raw === "/dev/null") { current = null; continue }
      const unquoted = raw.startsWith('"') ? JSON.parse(raw) as string : raw
      const path = unquoted.replace(/^b\//, "")
      current = []
      out.set(path, current)
    } else if (current && l.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l)
      if (!m) continue
      const start = Number(m[1])
      const count = m[2] === undefined ? 1 : Number(m[2])
      for (let i = 0; i < count; i++) current.push(start + i)
    }
  }
  return out
}

/**
 * Business-content findings for every line added since `base`, against the working tree (in CI, the checked-out
 * commit). Throws when `base` is not a commit here: CI passes it, and a check that could not compare must not pass.
 */
export function scanBusiness(root: string, base: string): CanonFinding[] {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 })
  try {
    git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`])
  } catch {
    throw new Error(`canon check: ${base} is not a commit here, so the added lines cannot be found`)
  }
  const diff = git(["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-U0", "-M", "--diff-filter=AMR", base, "--"])
  const out: CanonFinding[] = []
  for (const [path, added] of addedLines(diff)) {
    if (!added.length || exempt(path)) continue
    let text: string
    try {
      text = readFileSync(join(root, path), "utf8")
    } catch {
      continue // gone from the working tree since: nothing of it is being added
    }
    out.push(...findBusinessContent(path, text.split("\n"), added))
  }
  return out
}

/** The base for a local run: where this branch left origin/main. CI passes --since instead. */
function localBase(root: string): string | null {
  try {
    return execFileSync("git", ["merge-base", "HEAD", "origin/main"], { cwd: root, encoding: "utf8" }).trim() || null
  } catch {
    return null
  }
}

function main() {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
  const baseline = JSON.parse(readFileSync(join(root, "scripts/canon/baseline.json"), "utf8")) as BaselineEntry[]
  const known = new Set(baseline.map(baselineKey))
  const all = scan(root)
  const found = all.filter((f) => !known.has(baselineKey(f)))
  const stale = baseline.filter((b) => !all.some((f) => baselineKey(f) === baselineKey(b)))
  if (stale.length) console.log(`canon check: ${stale.length} baseline entr${stale.length === 1 ? "y is" : "ies are"} fixed and can be removed:\n${stale.map((b) => `  ${b.path}  ${b.rule}  ${b.value}`).join("\n")}`)

  // Business content reads the lines added since a base. CI passes it (--since); a local run compares with where the
  // branch left origin/main, and says so when it cannot.
  const i = process.argv.indexOf("--since")
  const since = i > 0 ? process.argv[i + 1] : undefined
  if (i > 0 && !since) {
    console.error("canon check: --since needs a commit")
    process.exit(1)
  }
  const base = since ?? localBase(root)
  let business: CanonFinding[] = []
  if (base) business = scanBusiness(root, base)
  else console.log("canon check: business content not checked (no --since, and no origin/main to compare with).")

  if (!found.length && !business.length) {
    console.log(`canon check: no single-source value outside its owner (${baseline.length} known in the baseline).`)
    if (base) console.log(`canon check: no money-shaped figure on a line added since ${base.slice(0, 12)}.`)
    return
  }
  if (found.length) {
    console.error(`canon check: ${found.length} finding(s).\n`)
    for (const f of found) console.error(`  ${f.path}:${f.line}  ${f.rule}  ${f.value}`)
    console.error(
      `\nImport the value from its owner instead of restating it: ${OWNERS.jurisdiction} (jurisdiction), ` +
        `${OWNERS.mailchimp} (brandTag / sourceTag / statusTag), ${OWNERS.roster} (BRANDS).`,
    )
    if (process.argv.includes("--baseline")) {
      const seen = new Set<string>()
      console.error(`\n${JSON.stringify(found.filter((f) => !seen.has(baselineKey(f)) && seen.add(baselineKey(f))).map((f) => ({ path: f.path, rule: f.rule, value: f.value, reason: "" })), null, 2)}`)
    }
  }
  if (business.length) {
    // Path and line only: the line is in the diff for anyone who needs it, and this log is public.
    console.error(`${found.length ? "\n" : ""}canon check: ${business.length} money-shaped figure(s) on added lines (business content).\n`)
    for (const f of business) console.error(`  ${f.path}:${f.line}  ${BUSINESS_RULE}`)
    console.error(
      "\nGates, rates, internal costs and bands are never written in this public repository; they live in 434-context." +
        "\nIf the figure is internal, take it out (a pushed figure is already public: say so in the pull request)." +
        "\nIf it is public (a published price or band) or made up (a test), say so on that line or the line above, in a" +
        "\ncomment: `canon: public figure` or `canon: invented figure`. Never restate the figure anywhere to clear this.",
    )
  }
  process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()

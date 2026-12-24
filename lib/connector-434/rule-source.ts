/**
 * read_rule_source: the documents that govern 434's judgment, read only, for the owner's sign-in on the 434 connector
 * (TSK-134; founder, 2026-12-18, option b). Scheduled cloud runs have no copy of 434-context, so without this they could
 * only flag an item, never check it against the rule.
 *
 * - Five documents, by key. There is no path argument: another document is a change to RULE_SOURCES, in the founder's
 *   lane, so the tool cannot grow into a general reader of the repository.
 * - The owner only, and through Claude only (mayReadRuleSources), in the tool list (tools.ts connectorToolsFor) and again
 *   here, before anything is read. Another assistant on the owner's sign-in is a change to RULE_SOURCE_CLIENTS.
 * - Read at `main`'s commit when it is called, through the read-only 434 Skill Reader App (lib/skills/source.ts).
 * - It fails closed: a file that cannot be read, or that carries no version line, is not served.
 * - The documents run to about 150,000 characters, more than an assistant takes in one result. So a call without a
 *   section returns the version and the headings; the whole text comes only when `section` is "all".
 *
 * No network here: the route passes the reader in. The log fields it returns hold keys, versions, commits and fixed
 * codes, never a document's text or anything the caller typed.
 */
import type { Caller434, Tool434 } from "./tools"
import { sha256 } from "./work"

export const READ_RULE_SOURCE = "read_rule_source"

/** The only files the tool serves, by key, as paths in 434-context. */
export const RULE_SOURCES = {
  "434-policy": "05 System of Record/policy/434-policy.md",
  "security-policy": "06 Standards/434_Security_Policy.md",
  "master": "00 Governing/434_MEDIA_Master_Contextual_Document_v2_0_Locked.md",
  "display-and-design-standard": "00 Governing/434_Display_and_Design_Standard.md",
  "visual-system": "07 Visual System/source/434-visual-system-final-spec.md",
} as const
export type RuleSourceKey = keyof typeof RULE_SOURCES
export const RULE_SOURCE_KEYS = Object.keys(RULE_SOURCES) as [RuleSourceKey, ...RuleSourceKey[]]

/**
 * The assistants it answers, by the name of the Auth0 client their token proves (lib/owned-meta-oauth.ts), never by what a
 * call says it is. Polí's scheduled runs are Claude's.
 */
export const RULE_SOURCE_CLIENTS: readonly string[] = ["claude"]

/** Whether this caller may read the rule sources: the owner, through an assistant on RULE_SOURCE_CLIENTS. */
export const mayReadRuleSources = (caller: Pick<Caller434, "owner" | "client">): boolean =>
  caller.owner === true && typeof caller.client === "string" && RULE_SOURCE_CLIENTS.includes(caller.client)

/** The `section` that asks for the whole document. */
export const WHOLE_DOCUMENT = "all"
/**
 * A section longer than this comes as its opening text and the headings inside it, never cut short without saying so.
 * The same size as a page of my_open_tasks, for the same reason (work.ts OPEN_TASKS_PAGE_CHARS).
 */
export const SECTION_MAX_CHARS = 36_000

export const RULE_SOURCE_TOOL: Tool434 = {
  name: READ_RULE_SOURCE,
  title: "Read a rule source",
  description:
    `The owner only. Read one of 434's governing documents as it stands on 434-context's main branch: ${RULE_SOURCE_KEYS.join(", ")}. ` +
    "Returns its version, commit and sha256: state the version you read. Without a section it returns the headings, not the text; " +
    `then ask for the smallest section you need, by its number (e.g. 7.1) or its heading. section "${WHOLE_DOCUMENT}" returns the whole document. ` +
    "These are internal: never quote their gates, rates or figures to anyone outside 434. If one cannot be read, say so and flag the item; do not guess. Read only.",
  readOnly: true,
  class: "read",
}

/** The version line all five carry above their first section: `**Version 1.2.3 — …` or `**Version:** 1.2`. */
const VERSION_LINE = /^\*\*Version(?::\*\*)?[ \t]+(\d+(?:\.\d+)+)(?=[\s*]|$)/m

interface Heading { line: string; level: number; start: number }

/** Every heading, in order, with where it starts. A `#` line inside a code fence is not one. */
function headingsOf(text: string): Heading[] {
  const found: Heading[] = []
  let start = 0, fenced = false
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const marks = fenced ? null : /^(#{1,6})\s+\S/.exec(line)
    if (marks) found.push({ line: line.trim(), level: marks[1].length, start })
    start += line.length + 1
  }
  return found
}

const plain = (s: string) => s.trim().replace(/^#+\s*/, "").replace(/^(§|section\s)\s*/i, "").replace(/\s+/g, " ").replace(/\.$/, "").toLowerCase()

/** What a heading answers to: its whole text, its number, or its text without the number. */
function namesOf(h: Heading): string[] {
  const whole = plain(h.line)
  const numbered = /^(\d+(?:\.\d+)*)\.?\s+(.+)$/.exec(whole)
  return numbered ? [whole, numbered[1], numbered[2]] : [whole]
}

/** lib/skills/source.ts resolveCommit and readFileAt. */
export interface RuleSourceReader {
  resolveCommit(ref: string): Promise<string>
  readFileAt(commit: string, path: string): Promise<string>
}

export interface RuleSourceAnswer {
  ok: boolean
  body: Record<string, unknown>
  /** What the call log may hold. */
  logged: Record<string, unknown>
}

export async function readRuleSource(caller: Pick<Caller434, "owner" | "client">, args: { doc: string; section?: string }, source: RuleSourceReader): Promise<RuleSourceAnswer> {
  const refuse = (code: string, error: string, logged: Record<string, unknown> = {}, body: Record<string, unknown> = {}): RuleSourceAnswer =>
    ({ ok: false, body: { error, code, ...body }, logged: { ...logged, refused: code } })

  if (caller.owner !== true) return refuse("not-owner", "Only the owner can read the rule sources through the connector.")
  if (!mayReadRuleSources(caller)) return refuse("other-assistant", "The rule sources are not served to this assistant.")
  const doc = RULE_SOURCE_KEYS.find((k) => k === args.doc)
  if (!doc) return refuse("unknown-doc", `No such document. Use one of: ${RULE_SOURCE_KEYS.join(", ")}.`)

  const path = RULE_SOURCES[doc]
  let commit: string | undefined, text: string
  try {
    commit = await source.resolveCommit("main")
    text = await source.readFileAt(commit, path)
  } catch (error) {
    console.error(`[connector-434] ${READ_RULE_SOURCE} failed:`, error instanceof Error ? error.message : error)
    return refuse("unreadable", `${doc} could not be read, so nothing is served. Say so and flag the item; do not guess.`, { doc, commit })
  }
  const all = headingsOf(text)
  const sections = all.filter((h) => h.level > 1)
  const version = VERSION_LINE.exec(text.slice(0, sections[0]?.start))?.[1]
  if (!version) return refuse("no-version", `${doc} carries no version line, so nothing is served. Say so and flag the item; do not guess.`, { doc, commit })

  const about = { doc, path, commit, version, sha256: sha256(text) }
  const logged = { doc, version, commit }
  const lines = (list: Heading[]) => list.map((h) => h.line)
  const asked = args.section?.trim()
  if (!asked) {
    return { ok: true, logged, body: { ...about, headings: lines(sections), how: `These are the headings, not the text. Ask for one as section, by its number or as listed; "${WHOLE_DOCUMENT}" returns all ${text.length} characters.` } }
  }
  if (asked.toLowerCase() === WHOLE_DOCUMENT) return { ok: true, logged: { ...logged, whole: true }, body: { ...about, section: WHOLE_DOCUMENT, content: text } }

  // A heading given exactly as listed wins, so one that shares its words with another can still be asked for.
  const exact = sections.filter((h) => h.line === asked)
  const hits = exact.length ? exact : sections.filter((h) => namesOf(h).includes(plain(asked)))
  if (hits.length !== 1) {
    return hits.length
      ? refuse("ambiguous-section", `${hits.length} headings match. Ask for one exactly as listed, or for the section it sits in.`, logged, { ...about, headings: lines(sections) })
      : refuse("unknown-section", "No heading matches. Ask for one by its number or as listed.", logged, { ...about, headings: lines(sections) })
  }
  const [hit] = hits
  const end = all.find((h) => h.start > hit.start && h.level <= hit.level)?.start ?? text.length
  const inside = all.filter((h) => h.start > hit.start && h.start < end)
  if (end - hit.start > SECTION_MAX_CHARS && inside.length) {
    return { ok: true, logged, body: { ...about, section: hit.line, content: text.slice(hit.start, inside[0].start), headings: lines(inside), how: "This section is long: this is only its opening text. Ask for one of the headings inside it." } }
  }
  return { ok: true, logged, body: { ...about, section: hit.line, content: text.slice(hit.start, end) } }
}

/**
 * A catalog skill's files as the 434 connector serves them: layered loading (434 build sequence V1 item 4; founder,
 * 2026-12-02, "approve", the wider scope of Slice A, relayed by coordinator 32).
 *
 * Root cause (2026-12-02): a skill tool returned SKILL.md's body and a bare list of paths, and no connector tool could
 * read those paths. Every skill that keeps its procedure in `references/` was named but unreadable on the connector.
 * Now:
 *  1. **Required files load with the skill.** A skill names the files it cannot work without in SKILL.md's metadata,
 *     `required-files: "references/sop.md references/MANIFEST.md"` (space-separated paths inside the skill folder).
 *     The skill tool returns them inline with the body. A required file that is not in the folder, or is a script,
 *     makes the skill unservable: it fails closed.
 *  2. **Everything else is read on demand** with the connector's `read_skill_file(skill, path)`, at the same commit
 *     and fingerprint check as the skill tool. It mirrors the in-app engine's read_skill_file (lib/skills/loader.ts
 *     skillTools): a file of the skill's `resources` (any file but SKILL.md and scripts/), nothing outside it.
 *  3. **Coverage** (`unreachableFiles`): every file a skill's body names must be inline or readable. Scripts are run,
 *     not read, so a named script is reported separately (`namedScripts`): the connector cannot run one.
 *
 * Pure.
 */
import type { Skill, SkillFiles } from "../skills/loader"

/** SKILL.md's metadata key naming the files that load with the skill. */
export const REQUIRED_FILES_KEY = "required-files"
/** The connector tool that reads one more file of a skill. */
export const READ_SKILL_FILE = "read_skill_file"

const PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/

/** Whether the connector may hand out this path of the skill: one of its resources (not SKILL.md, not scripts/). */
export function isReadable(skill: Pick<Skill, "resources">, path: unknown): path is string {
  return typeof path === "string" && PATH.test(path) && !path.split("/").some((s) => s === "." || s === "..") && skill.resources.includes(path)
}

/** The skill's required files, from its metadata, with any problem (a missing file, a script, a bad path). */
export function requiredFiles(skill: Pick<Skill, "metadata" | "resources">, extra: readonly string[] = []): { paths: string[]; problems: string[] } {
  const named = [...(skill.metadata[REQUIRED_FILES_KEY] ?? "").split(/[\s,]+/).filter(Boolean), ...extra]
  const paths = [...new Set(named)]
  const problems = paths.filter((p) => !isReadable(skill, p)).map((p) => `required file "${p}" is not a readable file of the skill`)
  return { paths, problems }
}

export interface SkillPayload {
  /** SKILL.md's body. */
  instructions: string
  /** The required files, path → content, in path order. */
  files: Record<string, string>
  /** The other readable files, for read_skill_file. */
  other_files: string[]
  /** How to use the two. */
  how: string
}

/** What a skill tool returns, or the problems that make the skill unservable. */
export function skillPayload(skill: Skill, contents: SkillFiles, extra: readonly string[] = []): { ok: true; payload: SkillPayload } | { ok: false; problems: string[] } {
  const req = requiredFiles(skill, extra)
  if (req.problems.length) return { ok: false, problems: req.problems }
  const required = new Set(req.paths)
  const files = Object.fromEntries([...required].sort().map((p) => [p, contents[p] ?? ""]))
  const other = skill.resources.filter((p) => !required.has(p))
  const how = [
    required.size ? `The files under "files" load with the skill: read them before you start.` : "",
    other.length ? `Read any file under "other_files" with ${READ_SKILL_FILE}, giving skill "${skill.name}" and its path, when the instructions call for it.` : "",
    skill.scripts.length ? `This skill's scripts (${skill.scripts.join(", ")}) cannot run through the connector. Where a step needs one, stop and say which step and which script.` : "",
  ].filter(Boolean).join(" ")
  return { ok: true, payload: { instructions: skill.body, files, other_files: other, how } }
}

/** Paths a skill's body names: `references/…`, `assets/…`, `scripts/…` or any other path with a folder and a file. */
export function namedPaths(body: string): string[] {
  const found = new Set<string>()
  const re = /(?:`|\]\(|\s|^)((?:references|assets|scripts|data|templates|examples)\/[A-Za-z0-9_./-]*[A-Za-z0-9_-]\.[A-Za-z0-9]{1,6})(?=[`)\s.,;:]|$)/gm
  for (const m of body.matchAll(re)) found.add(m[1])
  return [...found].sort()
}

/** Files the body names that are neither inline nor readable: on the connector, the skill could not reach them. */
export function unreachableFiles(skill: Skill, extra: readonly string[] = []): string[] {
  const inline = new Set(requiredFiles(skill, extra).paths)
  return namedPaths(skill.body).filter((p) => !p.startsWith("scripts/") && !inline.has(p) && !isReadable(skill, p))
}

/** Scripts the body names: the connector cannot run them. */
export const namedScripts = (skill: Skill) => namedPaths(skill.body).filter((p) => p.startsWith("scripts/"))

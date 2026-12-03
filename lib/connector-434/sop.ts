/**
 * The Chief of Staff's procedure as the connector serves it, and the version gate on its writes (434 build sequence V1
 * item 4; founder, 2026-12-02, "approve", Slice A only).
 *
 * Root cause (2026-12-02, 12:18Z): `skill_chief_of_staff` returned SKILL.md's body and a list of paths. SKILL.md says
 * the procedure is `references/sop.md` and does not restate it, and no connector tool could read that file, so a
 * scheduled true-up wrote a task without the SOP. And `skill_version` passed a format check only. So now:
 *  - the skill tool returns the SOP and its manifest inline, with the published version (`servedSkillOf`);
 *  - every write refuses a `skill_version` that is not the published version, and a missing one (`versionRefusal`).
 *    It fails closed: when the published version cannot be read, nothing is written.
 *
 * The published version is the one the connector serves: SKILL.md's `metadata.version` at the founder's pin of
 * `chief-of-staff` when there is one, otherwise at the catalog's commit on `main`. The manifest's sop.md row must carry
 * the same version (the SKILL says they are kept equal); when they differ, there is no published version.
 *
 * GitHub stays the single source: nothing is copied into this repository, and nobody uploads anything when a version
 * changes.
 *
 * Pure.
 */
import { WorkRefused } from "./work"

export const SOP_FILE = "references/sop.md"
export const MANIFEST_FILE = "references/MANIFEST.md"
/** The flag a run puts on the brief it gives instead of writing, when it could not load the SOP. */
export const SOP_NOT_LOADED = "SOP not loaded"

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/

/** The version in the manifest's `sop.md` row (`| sop.md | <source> | 1.6.8 | <hash> |`), or null. */
export function manifestSopVersion(manifest: string | undefined): string | null {
  for (const line of (manifest ?? "").split("\n")) {
    const cells = line.split("|").map((c) => c.trim())
    if (cells[1] === "sop.md") return cells.find((c) => VERSION.test(c)) ?? null
  }
  return null
}

export interface ServedSkill {
  /** The published version, e.g. 1.6.8. */
  version: string
  /** SKILL.md's body. */
  instructions: string
  sop: string
  manifest: string
}

/**
 * What the skill tool serves, from the files read at the served commit and SKILL.md's metadata. Null when the SOP or
 * the manifest is missing, or the two versions are absent or differ: then nothing is served and nothing is written.
 */
export function servedSkillOf(files: Record<string, string>, metadata: Record<string, string>, body: string): ServedSkill | null {
  const sop = files[SOP_FILE]
  const manifest = files[MANIFEST_FILE]
  const version = (metadata.version ?? "").trim()
  if (!sop?.trim() || !manifest?.trim() || !VERSION.test(version) || manifestSopVersion(manifest) !== version) return null
  return { version, instructions: body, sop, manifest }
}

const LOAD = `Call skill_chief_of_staff, read the SOP it returns, and pass its version as skill_version. If you cannot load it, write nothing: give the person only the brief, flagged "${SOP_NOT_LOADED}".`

/**
 * Why a write may not go ahead under this skill_version, or null. `given` is as stored (`chief-of-staff@1.6.8`) or
 * undefined when the call gave none; `published` is the served version, or null when it could not be read.
 */
export function versionRefusal(given: string | undefined, published: string | null): WorkRefused | null {
  if (!published) return new WorkRefused(`The published Chief of Staff SOP could not be read, so nothing was written. Give the person only the brief, flagged "${SOP_NOT_LOADED}".`, "sop-unavailable")
  const v = given?.replace(/^.*@/, "")
  if (!v) return new WorkRefused(`skill_version is missing. Nothing was written. ${LOAD}`, "sop-not-loaded")
  if (v !== published) return new WorkRefused(`skill_version ${v} is not the published Chief of Staff version (${published}). Nothing was written. ${LOAD}`, "stale-skill-version")
  return null
}

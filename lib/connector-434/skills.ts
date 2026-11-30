/**
 * One connector tool per catalog skill (434 build sequence V1 item 4, "one tool per permitted skill from the catalog";
 * Connector SOP §5; Polí slice 2). The tool hands the assistant the skill's procedure at the founder's pinned commit,
 * with its version, so every assistant loads the same version (plan decision 8). It runs nothing.
 *
 * A skill becomes a tool only when all of these hold (Connector SOP §5: "only once it is pinned and its exam
 * passes"; founder approval of the slice-2 plan, 2026-11-30, "exam gate now"):
 *  - the catalog lists it `active`, with an exam whose status is `passed`;
 *  - its data class is not `client-sealed` (sealed client material is returned only in the admin, Security §7.1);
 *  - the founder has pinned it (`agent_skills/<name>`), so it is read at that commit and must hash to the pin;
 *  - the caller holds it (lib/connector-434/permissions.ts).
 * On 2026-11-30 no catalog skill has a passed exam, so no skill tool is listed yet.
 *
 * Pure. The route reads the catalog, the pins and the skill files.
 */

export const SKILL_TOOL_PREFIX = "skill_"
/** The exam status a catalog entry must carry. */
export const EXAM_PASSED = "passed"

export interface CatalogSkill {
  name: string
  version: string | null
  status: string | null
  dataClass: string | null
  examStatus: string
  description: string
}

/** The catalog file (03 Skills/skills-index.json), read leniently: an entry that is not an object is left out. */
export function catalogSkills(catalogText: string): CatalogSkill[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(catalogText)
  } catch {
    return []
  }
  const skills = (parsed as { skills?: unknown })?.skills
  if (!skills || typeof skills !== "object") return []
  const str = (v: unknown) => (typeof v === "string" ? v : null)
  return Object.entries(skills as Record<string, unknown>)
    .filter(([, e]) => e && typeof e === "object")
    .map(([name, raw]) => {
      const e = raw as Record<string, unknown>
      const exam = (e.exam ?? {}) as Record<string, unknown>
      return { name, version: str(e.version), status: str(e.status), dataClass: str(e.data_class), examStatus: str(exam.status) ?? "none", description: str(e.description) ?? "" }
    })
}

/** The skills that may become tools before the caller's grants are applied: active, exam passed, not sealed, pinned. */
export function servableSkills(catalog: CatalogSkill[], pinned: ReadonlySet<string>): CatalogSkill[] {
  return catalog.filter((s) => s.status === "active" && s.examStatus === EXAM_PASSED && s.dataClass !== "client-sealed" && pinned.has(s.name))
}

/** The tool name for a skill: `skill_` and the name with hyphens as underscores. */
export const skillToolName = (skill: string) => `${SKILL_TOOL_PREFIX}${skill.replace(/-/g, "_")}`

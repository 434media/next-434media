/**
 * One connector tool per catalog skill (434 build sequence V1 item 4, "one tool per permitted skill from the catalog";
 * Connector SOP §5; Polí slice 2). The tool hands the assistant the skill's procedure at the founder's pinned commit,
 * with its version, so every assistant loads the same version (plan decision 8). It runs nothing.
 *
 * For the owner, on his instruction, every active catalog skill that is not client-sealed is a tool, exam or not
 * (founder, 2026-11-30: "his instruction is the approval"; exams gate only unattended runs and other people). A
 * pinned skill is read at its pin and checked against it; an unpinned one at the catalog's commit.
 *
 * For everyone else a skill becomes a tool only when all of these hold (Connector SOP §5: "only once it is pinned and
 * its exam passes"; founder approval of the slice-2 plan, 2026-11-30):
 *  - the catalog lists it `active`, with an exam whose status is `passed`;
 *  - its data class is not `client-sealed` (sealed client material is returned only in the admin, Security §7.1);
 *  - the founder has pinned it (`agent_skills/<name>`), so it is read at that commit and must hash to the pin;
 *  - the caller holds it (lib/connector-434/permissions.ts).
 * On 2026-11-30 no catalog skill has a passed exam, so only the owner sees skill tools.
 *
 * And for everyone, the owner included (founder, 2026-12-02, the wider Slice A): the skill has a connector bundle, a
 * `skills-api` executor (`03 Skills/<name>/`), because that folder is what the connector reads. An adapter-only skill
 * (`executors` names only `claude-code`: add-work-record, brand-content-production, meta-account-governance) points
 * to an SOP in `06 Standards/` and runs in a session on 434-context; read from the connector it was "Nothing at 03
 * Skills/<name>", so it is not offered. A skill served by the connector must work when loaded from it.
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
  /** Whether it has a connector bundle: a `skills-api` executor, the `03 Skills/<name>/` folder the connector reads. */
  bundle: boolean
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
      const executors = (e.executors ?? {}) as Record<string, unknown>
      const bundle = str(executors["skills-api"])?.replace(/\/+$/, "") === `03 Skills/${name}`
      return { name, version: str(e.version), status: str(e.status), dataClass: str(e.data_class), examStatus: str(exam.status) ?? "none", description: str(e.description) ?? "", bundle }
    })
}

/**
 * The skills that may become tools before the caller's grants are applied. Never a retired or client-sealed skill, nor
 * one without a connector bundle. For
 * the owner, every other one; for anyone else, only one whose exam passed and which the founder pinned.
 */
export function servableSkills(catalog: CatalogSkill[], pinned: ReadonlySet<string>, owner = false): CatalogSkill[] {
  return catalog.filter((s) => s.status === "active" && s.dataClass !== "client-sealed" && s.bundle && (owner || (s.examStatus === EXAM_PASSED && pinned.has(s.name))))
}

/** The tool name for a skill: `skill_` and the name with hyphens as underscores. */
export const skillToolName = (skill: string) => `${SKILL_TOOL_PREFIX}${skill.replace(/-/g, "_")}`

import { NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { requireFounderStepUp } from "@/lib/founder-step-up-server"

export const runtime = "nodejs"
export const maxDuration = 60

/**
 * The skill pin (V1 item 4, the proof slice): which version of a skill the engine runs. Founder only. A run reads the
 * skill at the pinned commit and refuses a folder that does not hash to the pinned fingerprint, so a change merged to
 * 434-context runs only after the founder pins it here. Nothing else writes `agent_skills` (it is a protected target:
 * lib/engine/protected-config.ts).
 *
 * GET  → the current pin, or null, and the source's coverage: the repositories the App's installation covers and its
 *        permissions, read live with a short-lived Metadata: read token that is revoked at once (lib/skills/source.ts).
 * POST { skill?: <name>, ref?: "main" | <commit>, model?: <slug> } → reads the skill and the catalog at that commit,
 *       checks the skill (lib/skills/loader.ts parseSkill), takes the autonomy ceiling from the catalog, and stores the
 *       pin. `skill` is the intake skill (the default) or the Ask panel's `admin-ask` (Ask panel slice 1).
 * GET ?skill=<name> reads that skill's pin.
 *
 * Only these skills can be pinned. The Ask skill is always pinned on Haiku (lib/ask/limits.ts ASK_MODEL), whatever the
 * catalog or the body names: the founder's cost decision (2026-11-18), and the model its runs use.
 *
 * `chief-of-staff` (founder, 2026-12-02, Slice A): pinned, the 434 connector serves the Chief of Staff at the pin, and
 * every write must carry the pinned version, so a scheduled run can name a fixed version. Unpinned, the connector
 * serves `main` live. Its pin is refused unless the SOP and manifest are there at one version
 * (lib/connector-434/sop.ts). DELETE ?skill=chief-of-staff removes the pin, back to `main`.
 */
const SKILLS = ["434-intake-qualification", "admin-ask", "chief-of-staff"] as const
/** The skills whose pin may be removed: only the Chief of Staff, which serves `main` without one. */
const UNPINNABLE = ["chief-of-staff"] as const
const skillOf = (v: unknown) => ((SKILLS as readonly unknown[]).includes(v) ? (v as (typeof SKILLS)[number]) : null)

export async function GET(req: Request) {
  const auth = await requireFounder("GET /api/admin/agent/skills/pin")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const SKILL = skillOf(new URL(req.url).searchParams.get("skill") ?? SKILLS[0])
  if (!SKILL) return NextResponse.json({ error: `skill is one of ${SKILLS.join(", ")}` }, { status: 400 })
  const { readPin } = await import("@/lib/agent/intake-server")
  const { installationCoverage } = await import("@/lib/skills/source")
  // The source's coverage, read live: which repositories the App's installation covers and what it may do there.
  const source = await installationCoverage().catch((e: unknown) => ({ ok: false, problems: [e instanceof Error ? e.message : String(e)] }))
  return NextResponse.json({ pin: await readPin(SKILL), source })
}

export async function POST(req: Request) {
  const auth = await requireFounder("POST /api/admin/agent/skills/pin")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const step = await requireFounderStepUp("skill-pin", "POST /api/admin/agent/skills/pin")
  if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })
  let body: { skill?: unknown; ref?: unknown; model?: unknown }
  try {
    body = await req.json()
  } catch {
    body = {}
  }
  const SKILL = skillOf(body.skill ?? SKILLS[0])
  if (!SKILL) return NextResponse.json({ error: `skill is one of ${SKILLS.join(", ")}` }, { status: 400 })
  const ref = typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : "main"
  const asked = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined
  const model = SKILL === "admin-ask" ? (await import("@/lib/ask/limits")).ASK_MODEL : asked

  const [{ resolveCommit, readSkillAt, readFileAt, catalogEntry, CATALOG_PATH }, { parseSkill }, { modelAllowed }, { sha256 }, { AUTONOMY_LEVELS }, { AGENT_SKILLS_COLLECTION }, { getDb }] = await Promise.all([
    import("@/lib/skills/source"),
    import("@/lib/skills/loader"),
    import("@/lib/engine/models"),
    import("@/lib/engine/protected-config"),
    import("@/lib/engine/tool-policy"),
    import("@/lib/agent/intake"),
    import("@/lib/firebase-admin"),
  ])
  if (model && !modelAllowed(model)) return NextResponse.json({ error: `Model ${model} is not on the engine's allow-list` }, { status: 400 })
  try {
    const commit = await resolveCommit(ref)
    const files = await readSkillAt(SKILL, commit)
    const parsed = parseSkill(files, { folder: SKILL })
    if (!parsed.ok) return NextResponse.json({ error: "The skill fails its checks at this commit", problems: parsed.problems }, { status: 422 })
    if (SKILL === "chief-of-staff") {
      const { servedSkillOf } = await import("@/lib/connector-434/sop")
      if (!servedSkillOf(files, parsed.skill.metadata, parsed.skill.body)) return NextResponse.json({ error: "The Chief of Staff's SOP and manifest are not at one version at this commit, so it cannot be pinned" }, { status: 422 })
    }
    const catalogText = await readFileAt(commit, CATALOG_PATH)
    const entry = catalogEntry(catalogText, SKILL)
    if (!entry.autonomy_ceiling || !(AUTONOMY_LEVELS as readonly string[]).includes(entry.autonomy_ceiling)) {
      return NextResponse.json({ error: "The catalog gives this skill no autonomy ceiling; no run without one" }, { status: 422 })
    }
    const pin = {
      skill: SKILL,
      commit,
      sha256: parsed.skill.sha256,
      catalogSha256: sha256(catalogText),
      ceiling: entry.autonomy_ceiling,
      ...(model ?? entry.model ? { model: model ?? entry.model! } : {}),
      ...(parsed.skill.metadata.version ? { version: parsed.skill.metadata.version } : {}),
      pinnedBy: "founder",
      pinnedAt: new Date().toISOString(),
    }
    if (pin.model && !modelAllowed(pin.model)) return NextResponse.json({ error: `The catalog's model ${pin.model} is not on the engine's allow-list` }, { status: 422 })
    await getDb().collection(AGENT_SKILLS_COLLECTION).doc(SKILL).set(pin)
    console.info(`[POST /api/admin/agent/skills/pin] ${SKILL} pinned at ${commit.slice(0, 7)} (${parsed.skill.sha256.slice(0, 12)})`)
    return NextResponse.json({ pin })
  } catch (e) {
    console.error("[POST /api/admin/agent/skills/pin]", e)
    return NextResponse.json({ error: e instanceof Error ? e.message : "Pin failed" }, { status: 502 })
  }
}

export async function DELETE(req: Request) {
  const auth = await requireFounder("DELETE /api/admin/agent/skills/pin")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const step = await requireFounderStepUp("skill-pin", "DELETE /api/admin/agent/skills/pin")
  if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })
  const skill = new URL(req.url).searchParams.get("skill")
  if (!(UNPINNABLE as readonly (string | null)[]).includes(skill)) return NextResponse.json({ error: `Only ${UNPINNABLE.join(", ")} can be unpinned` }, { status: 400 })
  const [{ AGENT_SKILLS_COLLECTION }, { getDb }] = await Promise.all([import("@/lib/agent/intake"), import("@/lib/firebase-admin")])
  try {
    await getDb().collection(AGENT_SKILLS_COLLECTION).doc(skill!).delete()
    console.info(`[DELETE /api/admin/agent/skills/pin] ${skill} unpinned; it follows main`)
    return NextResponse.json({ pin: null })
  } catch (e) {
    console.error("[DELETE /api/admin/agent/skills/pin]", e)
    return NextResponse.json({ error: "The pin could not be removed" }, { status: 502 })
  }
}

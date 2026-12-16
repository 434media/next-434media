import { NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { requireFounderStepUp } from "@/lib/founder-step-up-server"

export const runtime = "nodejs"
export const maxDuration = 60

/**
 * The kill switch (V1 item 4, the proof slice). Founder only.
 * GET  → the switch as stored.
 * POST { action: "stop" }   → stops everything: nothing new runs or sends; open tasks are cancelled, and any caught
 *                             mid-send go to a person.
 * POST { action: "resume" } → clears the stop; modes and send flags stay as they were.
 * POST { intakeMode?: "off" | "proof" | "draft", intakeSends?: boolean } → sets intake's mode and its send flag.
 * POST { ask: boolean } → turns the Ask panel on or off (lib/ask/). Off at merge; a stop turns it off too.
 * POST { poliMode?: "off" | "proof" | "draft" } → sets Polí's rule pass (lib/agent/poli.ts). Off at merge.
 * POST { scoutMode?: "off" | "proof" } → sets the skill scout (lib/agent/scout.ts; V1 item 5). Draft, which writes its
 *                                      proposals to To do (slice 2), is refused until Polí's cut-over (build sequence
 *                                      item 5: "Draft (slice 4) wait[s] for Polí's cut-over").
 */
export async function GET() {
  const auth = await requireFounder("GET /api/admin/agent/controls")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { readStoredControls } = await import("@/lib/agent/review-server")
  return NextResponse.json({ controls: await readStoredControls() })
}

export async function POST(req: Request) {
  const auth = await requireFounder("POST /api/admin/agent/controls")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  let body: { action?: unknown; intakeMode?: unknown; intakeSends?: unknown; ask?: unknown; poliMode?: unknown; scoutMode?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const server = await import("@/lib/agent/review-server")
  try {
    if (body.action === "stop") {
      const out = await server.stopAgents()
      console.warn(`[POST /api/admin/agent/controls] STOP: ${out.cancelled.length} cancelled, ${out.reconcile.length} to reconcile`)
      return NextResponse.json({ stopped: true, ...out, controls: await server.readStoredControls() })
    }
    const change: { intakeMode?: "off" | "proof" | "draft"; intakeSends?: boolean; ask?: boolean; poliMode?: "off" | "proof" | "draft"; scoutMode?: "off" | "proof"; resume?: boolean } = {}
    if (body.action === "resume") change.resume = true
    if (body.intakeMode === "off" || body.intakeMode === "proof" || body.intakeMode === "draft") change.intakeMode = body.intakeMode
    if (typeof body.intakeSends === "boolean") change.intakeSends = body.intakeSends
    if (typeof body.ask === "boolean") change.ask = body.ask
    if (body.poliMode === "off" || body.poliMode === "proof" || body.poliMode === "draft") change.poliMode = body.poliMode
    if (body.scoutMode === "draft") return NextResponse.json({ error: "The skill scout's Draft waits for Polí's cut-over (build sequence item 5); Proof reports what it would propose" }, { status: 400 })
    if (body.scoutMode === "off" || body.scoutMode === "proof") change.scoutMode = body.scoutMode
    if (!Object.keys(change).length) return NextResponse.json({ error: "Nothing to change" }, { status: 400 })
    // Loosening (a resume, a mode up, sends on, Ask on) needs Touch ID too (TSK-114, H8); tightening stays one click.
    // The switch as stored decides which; when it cannot be read, the change counts as loosening.
    const [{ controlsChangeLoosens }, { INTAKE_SKILL }, { POLI_SKILL }, { SCOUT_SKILL }] = await Promise.all([
      import("@/lib/founder-step-up"),
      import("@/lib/agent/intake"),
      import("@/lib/agent/poli"),
      import("@/lib/agent/scout"),
    ])
    const before = await server
      .readStoredControls()
      .then((c) => ({
        intakeMode: c.skills[INTAKE_SKILL] ?? "off",
        poliMode: c.skills[POLI_SKILL] ?? "off",
        scoutMode: c.skills[SCOUT_SKILL] ?? "off",
        intakeSends: c.sends.intake_reply === true,
        ask: c.ask === true,
      }))
      .catch(() => null)
    if (controlsChangeLoosens(before, change)) {
      const step = await requireFounderStepUp("agents-loosen", "POST /api/admin/agent/controls")
      if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })
    }
    return NextResponse.json({ controls: await server.setControls(change) })
  } catch (e) {
    console.error("[POST /api/admin/agent/controls]", e)
    return NextResponse.json({ error: "The switch could not be changed" }, { status: 500 })
  }
}

import { NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"

export const runtime = "nodejs"
export const maxDuration = 120

/**
 * GET /api/admin/agent/scout: the skill scout's pass, run now (V1 item 5, slice 1). Founder only. The same pass the daily
 * `skill-scout` cron runs (lib/agent/scout-server.ts), under the same switch: `off` reads nothing; `proof` (and, in
 * this slice, `draft`) reports what it would propose. It writes nothing in any mode, so reading it is safe to repeat.
 * Rules only; no model call. Counts and codes only: no one's words.
 */
export async function GET() {
  const auth = await requireFounder("GET /api/admin/agent/scout")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    const { runScoutPassLive, scoutView } = await import("@/lib/agent/scout-server")
    return NextResponse.json(scoutView(await runScoutPassLive()))
  } catch (e) {
    console.error("[GET /api/admin/agent/scout]", e)
    return NextResponse.json({ error: "The skill scout could not run" }, { status: 500 })
  }
}

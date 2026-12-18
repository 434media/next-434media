import { NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"

export const runtime = "nodejs"
export const maxDuration = 120

/**
 * GET /api/admin/agent/scout: the skill scout's pass, read now (V1 item 5). Founder only. The same plan the daily
 * `skill-scout` cron makes (lib/agent/scout-server.ts), under the same switch: `off` reads nothing; `proof` and `draft`
 * report what it would propose and the Scout rows open on To do. It writes nothing in any mode (`write: false`): only
 * the daily cron writes proposals, so reading this is safe to repeat. Rules only; no model call. Counts, codes and ids
 * only: no one's words.
 */
export async function GET() {
  const auth = await requireFounder("GET /api/admin/agent/scout")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    const { runScoutPassLive, scoutView } = await import("@/lib/agent/scout-server")
    return NextResponse.json(scoutView(await runScoutPassLive({ write: false })))
  } catch (e) {
    console.error("[GET /api/admin/agent/scout]", e)
    return NextResponse.json({ error: "The skill scout could not run" }, { status: 500 })
  }
}

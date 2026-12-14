import { type NextRequest } from "next/server"
import { runCronJob } from "@/lib/cron-auth"

export const runtime = "nodejs"
export const maxDuration = 120

/**
 * GET /api/cron/skill-scout (daily; V1 item 5, the skill scout, slice 1). The scout's rules-only pass
 * (lib/agent/scout-server.ts): it reads the one log, the drafts' decisions, the exam reports, the pins and the skill
 * index, and reports what it would propose. No model call, no send, no write: in this slice it writes nothing in any
 * mode. Off at merge (`skill-scout` in the kill switch). The watchdog watches it as it watches every cron in
 * vercel.json.
 */
export async function GET(request: NextRequest) {
  return runCronJob("skill-scout", request, async () => {
    const { runScoutPassLive, scoutView, summarizeScout } = await import("@/lib/agent/scout-server")
    const r = await runScoutPassLive()
    const view = scoutView(r)
    return { message: summarizeScout(r), detail: { mode: view.mode, note: view.note, counts: "counts" in view ? view.counts : null, truncated: "truncated" in view ? view.truncated : false } }
  })
}

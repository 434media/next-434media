import { type NextRequest } from "next/server"
import { runCronJob } from "@/lib/cron-auth"

export const runtime = "nodejs"
export const maxDuration = 120

/**
 * GET /api/cron/skill-scout (daily; V1 item 5, the skill scout). The scout's rules-only pass
 * (lib/agent/scout-server.ts): it reads the one log, the drafts' decisions, the exam reports, the pins, the skill
 * index and the Scout rows on To do, and reports what it would propose. No model call, no send. In draft it writes each
 * proposal as one founder-owned Scout row (slice 2); Draft waits for Polí's cut-over, so until then it writes nothing.
 * The watchdog watches it as it watches every cron in vercel.json.
 */
export async function GET(request: NextRequest) {
  return runCronJob("skill-scout", request, async () => {
    const { runScoutPassLive, scoutView, summarizeScout } = await import("@/lib/agent/scout-server")
    const r = await runScoutPassLive()
    const view = scoutView(r)
    return { message: summarizeScout(r), detail: { mode: view.mode, note: view.note, counts: "counts" in view ? view.counts : null, proposed: r.proposed, truncated: "truncated" in view ? view.truncated : false } }
  })
}

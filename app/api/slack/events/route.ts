/**
 * Polí in Slack, on the 434 connector (Polí slice 4a; founder, 2026-12-05, "approved, 12-21"; cut-over 2026-12-21).
 * Slack's Events API posts here. Rules-only: fixed commands, no model call (decision D1). Replaces cos-crm-pilot's
 * `/api/slack/events` once the founder moves the Slack app's request URL (plan §7).
 *
 * The fence (lib/slack/fence.ts): production, or a preview fully on the staging store; anything else is refused before
 * the body is read. Then lib/slack/handler.ts checks the signature, the timestamp and the workspace and answers 200
 * inside Slack's 3 s; the work (claim, identity, command, reply, ledger) runs in `after()`.
 *
 * Capture mode, a preview-only switch (`CONNECTOR_434_SLACK_CAPTURE=1`): the work runs inline and the reply comes back
 * in the response instead of being posted, for the signed synthetic events of the preview test. No text is logged.
 */
import { after } from "next/server"
import { readAgentControls } from "@/lib/agent/controls"
import { firestoreAgentDb } from "@/lib/agent/ledger-server"
import { slackPersonOf } from "@/lib/connector-434/dispatch"
import { liveWorkDeps } from "@/lib/connector-434/work-server"
import { slackApi } from "@/lib/slack/api"
import { readSlackControls, slackFence } from "@/lib/slack/fence"
import { handleSlackRequest } from "@/lib/slack/handler"
import { parseSlackMembers } from "@/lib/slack/members"

export const runtime = "nodejs"
export const maxDuration = 60

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })

export async function POST(req: Request): Promise<Response> {
  const fence = slackFence()
  if (!fence.ok) {
    console.warn("[slack] refused:", fence.reason)
    return json(404, { error: "not_available" })
  }
  const rawBody = await req.text()
  const controls = () => (fence.env === "production" ? readAgentControls() : readSlackControls())
  const { response, work } = handleSlackRequest(rawBody, req.headers, {
    signingSecret: fence.signingSecret,
    teamId: fence.teamId,
    nowMs: () => Date.now(),
    api: slackApi(fence.botToken),
    members: parseSlackMembers(),
    person: (email) => slackPersonOf(email),
    controls,
    // Slack never uses the published version: its writes carry `via: "slack-command"` (decision D2). The switch is the
    // deployment's own, so a staging preview reads the staging store's.
    workDeps: async () => ({ ...(await liveWorkDeps(async () => null)), controls }),
    db: firestoreAgentDb(),
    capture: fence.capture,
  })
  if (!work) return response
  if (fence.capture) {
    try {
      const outcome = await work()
      return json(200, { ok: true, reply: outcome.reply, code: outcome.code })
    } catch {
      return json(200, { ok: false, code: "failed" })
    }
  }
  after(async () => {
    try {
      await work()
    } catch (error) {
      console.error("[slack] work failed:", error instanceof Error ? error.name : "error")
    }
  })
  return response
}

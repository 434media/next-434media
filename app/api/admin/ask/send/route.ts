import { NextResponse } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { requireFounderStepUp } from "@/lib/founder-step-up-server"

export const runtime = "nodejs"
export const maxDuration = 60

/**
 * POST /api/admin/ask/send { taskId, approvalId, hash }: the owner's click on an Ask Send card (lib/ask/send.ts). Founder
 * only. Approves exactly the draft the card showed and sends it as To do's Approve and send does, then closes the arrival
 * it answers. 409 when it may not go (switched off or stopped, no longer waiting, changed since shown).
 */
export async function POST(req: Request) {
  const auth = await requireFounder("POST /api/admin/ask/send")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const step = await requireFounderStepUp("send", "POST /api/admin/ask/send")
  if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })
  let body: Record<string, unknown> | null = null
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const [{ parseSendCard, sendFromCard }, { askPersonOf, afterAskWrite }, review, { firestoreAgentDb }, { readAgentControls }, { viewerOf }] = await Promise.all([
    import("@/lib/ask/send"),
    import("@/lib/ask/server"),
    import("@/lib/agent/review-server"),
    import("@/lib/agent/ledger-server"),
    import("@/lib/agent/controls"),
    import("@/lib/core-model/route-helpers"),
  ])
  const input = parseSendCard(body)
  if (!input) return NextResponse.json({ error: "taskId, approvalId and hash are required" }, { status: 400 })
  try {
    const { person } = await askPersonOf(auth.session)
    const sent = await sendFromCard(input, person, {
      db: firestoreAgentDb(),
      controls: () => readAgentControls(),
      approval: async (id) => {
        const [a, { approvalStatus }] = await Promise.all([review.readApproval(id), import("@/lib/send-approval")])
        return a ? { status: approvalStatus(a, new Date().toISOString()), hash: a.hash } : null
      },
      approve: async (id, shownHash) => {
        await review.decideApproval({ approvalId: id, decision: "approved", shownHash, reasonCode: "as-drafted", reason: "Sent from Ask on the owner's click" })
      },
      send: (id) => review.sendApproval(id, undefined, { instructed: true }),
    })
    let closed
    if (sent.sent) {
      const approval = await review.readApproval(input.approvalId)
      if (approval) closed = await review.closeArrivalLive(approval, auth.session.email, await viewerOf(auth.session))
      await afterAskWrite()
    }
    return NextResponse.json({ sent, ...(closed ? { closed } : {}) }, { status: sent.sent ? 200 : 409 })
  } catch (e) {
    const status = (e as { status?: unknown })?.status
    if (typeof status === "number" && status >= 400 && status < 500 && e instanceof Error) return NextResponse.json({ error: e.message }, { status })
    const name = (e as Error)?.name
    if (name === "ApprovalBlocked" || name === "LedgerRefused" || name === "DecisionRefused") return NextResponse.json({ error: (e as Error).message }, { status: 409 })
    console.error("[POST /api/admin/ask/send]", e)
    return NextResponse.json({ error: "The send could not be started. Check To do before trying again." }, { status: 500 })
  }
}

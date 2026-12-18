import { NextResponse, type NextRequest } from "next/server"
import { requireFounder } from "@/lib/founder-guard"

export const runtime = "nodejs"
export const maxDuration = 30

/**
 * The Scout drawer (V1 item 5, slice 2; Display Standard §3.14). Founder only: a proposal is his To do row, and the
 * drawer shows his own reasons in his words.
 *
 * GET  → the proposal: the row, each trigger with the records it cites (his reasons, read from `send_approvals` by id;
 *        the failed runs; the exam), and the evidence. It reads `crm_tasks` and `send_approvals` only, never the skill
 *        index, so it needs no GitHub App.
 * POST { decision: "approve", note? }                → Approve: build it. The row goes in progress for the build
 *                                                      coordinator, with his comment and the three hand-off lines.
 * POST { decision: "not-now", reason, note? }        → Not now, with a reason: not-now, handle-myself, evidence-wrong
 *                                                      or other (a note is required for other). The row closes.
 * Each decision is one transaction: the row's change and a ledger task for it (lib/agent/scout-server.ts
 * decideProposal). A row that is not a true Scout row answers 404; one closed or already decided, 409.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireFounder("GET /api/admin/agent/scout/[id]")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { id } = await ctx.params
  const [{ readProposal }, { ScoutRefused }] = await Promise.all([import("@/lib/agent/scout-server"), import("@/lib/agent/scout")])
  try {
    return NextResponse.json({ proposal: await readProposal(id) })
  } catch (e) {
    if (e instanceof ScoutRefused) return NextResponse.json({ error: e.message }, { status: e.status })
    console.error("[GET /api/admin/agent/scout/[id]]", e)
    return NextResponse.json({ error: "The proposal could not be read" }, { status: 500 })
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireFounder("POST /api/admin/agent/scout/[id]")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { id } = await ctx.params
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const [{ decideProposal }, { ScoutRefused, checkScoutDecision }, { firestoreAgentDb }] = await Promise.all([
    import("@/lib/agent/scout-server"),
    import("@/lib/agent/scout"),
    import("@/lib/agent/ledger-server"),
  ])
  try {
    const decision = checkScoutDecision(body)
    const out = await decideProposal(firestoreAgentDb(), id, decision, { name: auth.session.name, email: auth.session.email }, new Date().toISOString())
    return NextResponse.json(out)
  } catch (e) {
    if (e instanceof ScoutRefused) return NextResponse.json({ error: e.message }, { status: e.status })
    console.error("[POST /api/admin/agent/scout/[id]]", e)
    return NextResponse.json({ error: "The decision could not be saved" }, { status: 500 })
  }
}

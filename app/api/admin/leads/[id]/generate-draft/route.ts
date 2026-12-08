import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin, requireFullAdmin } from "@/lib/auth"
import { generateGatewayText, GATEWAY_TEXT_MODELS } from "@/lib/ai-gateway-text"
import { buildLeadOutreachPrompt } from "@/lib/lead-prompt"
import { getLeadById, updateLead, appendLeadActivity } from "@/lib/firestore-leads"

export const runtime = "nodejs"
export const maxDuration = 60

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}

// POST /api/admin/leads/[id]/generate-draft
// Body: optional { repName?: string } — defaults to the session user's name
//
// Calls Claude to draft a personalized outbound email. Writes the draft and
// `draft_generated_at` back to the lead. Auto-flips status `new` → `ready`
// since we now have something to send.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireFullAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params

  const lead = await getLeadById(id)
  if (!lead) return NextResponse.json({ error: "Lead not found" }, { status: 404 })

  // Optional rep name from body, falls back to session user
  let repName = auth.session.name || undefined
  try {
    const body = (await req.json().catch(() => ({}))) as { repName?: string }
    if (typeof body.repName === "string" && body.repName.trim()) {
      repName = body.repName.trim()
    }
  } catch {
    // body is optional — empty/non-JSON is fine
  }

  const { prompt, system } = buildLeadOutreachPrompt({ lead, repName })

  let draft: string
  try {
    draft = await generateGatewayText({
      model: GATEWAY_TEXT_MODELS.outreachDraft,
      task: { task: `lead:${id}`, kind: "outreach-draft", property: "434" },
      // A 4–6 sentence email is ~200 visible tokens, but thinking shares this
      // budget on Claude 5 — 600 truncated mid-sentence in testing. Unused
      // headroom is free (output bills per token generated), so keep it wide.
      maxTokens: 2000,
      effort: "low",
      // buildLeadOutreachPrompt's system text is constants only (brand context and voice
      // exemplars), byte-identical across leads, so drafting a run of leads reads it from cache.
      cacheSystem: true,
      system,
      prompt,
    })
    if (!draft) {
      throw new Error("Model returned an empty draft")
    }
  } catch (err) {
    console.error(`[POST /api/admin/leads/${id}/generate-draft] gateway error:`, err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to generate draft" },
      { status: 502 },
    )
  }

  // Persist draft + timestamp; auto-promote `new` → `ready` so the leads
  // queue surfaces it as actionable. Other statuses are preserved.
  try {
    const updated = await updateLead(id, {
      outreach_draft: draft,
      draft_generated_at: new Date().toISOString(),
      status: lead.status === "new" ? "ready" : lead.status,
    })
    await appendLeadActivity(id, {
      type: "draft_generated",
      actor: auth.session.email,
      detail: lead.outreach_draft ? "Regenerated outreach draft" : "Generated outreach draft",
    }).catch(() => {})
    return NextResponse.json({ success: true, lead: updated, draft })
  } catch (err) {
    console.error(`[POST /api/admin/leads/${id}/generate-draft] persist error:`, err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save draft" },
      { status: 500 },
    )
  }
}

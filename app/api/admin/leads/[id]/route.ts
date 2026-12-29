import { type NextRequest, NextResponse } from "next/server"
import { getSession, hasFullAdmin, isAuthorizedAdmin } from "@/lib/auth"
import { LEAD_OWNER_FIELDS, changesAny, ownsRecord } from "@/lib/admin-roles"
import { recordOwnerOf } from "@/lib/firestore-team-members"
import { deleteLead, getLeadById, updateLead, appendLeadActivity } from "@/lib/firestore-leads"
import { coldGateEditRefusal } from "@/lib/prospecting/scorer"
import { markPartnerListMemberPromoted } from "@/lib/firestore-partner-list-members"
import { markEventRegistrationPromoted } from "@/lib/firestore-event-registrations"
import { markEmailSignupPromoted } from "@/lib/firestore-email-signups"
import { markContactFormPromoted } from "@/lib/firestore-contact-forms"
import type { Lead, LeadUpdateInput } from "@/types/crm-types"

// Clear the promotion backlink on the audience record a lead was promoted from,
// so deleting the lead returns that record to a normal, re-promotable state
// (undo a mistaken promotion). Best-effort; logged on failure. Apollo-sourced
// leads have no audience record, so they're skipped.
async function clearAudienceBacklink(ref: NonNullable<Lead["origin_ref"]>): Promise<void> {
  switch (ref.collection) {
    case "partner_list_members":
      return markPartnerListMemberPromoted(ref.id, null)
    case "event_registrations":
      return markEventRegistrationPromoted(ref.id, null)
    case "email_signups":
      return markEmailSignupPromoted(ref.id, null)
    case "contact_forms":
      return markContactFormPromoted(ref.id, null)
    default:
      return
  }
}

export const runtime = "nodejs"

const VALID_STATUSES = new Set([
  "new",
  "ready",
  "contacted",
  "engaged",
  "converted",
  "archived",
])

// Mirrors LeadDisqualifiedReason in types/crm-types.ts. Captured when a lead is
// archived so the Funnel KPI surface can break down WHY leads were removed.
const VALID_DISQUALIFIED_REASONS = new Set([
  "low_score",
  "not_a_fit",
  "bad_info",
  "other",
])

const DISQUALIFIED_NOTE_MAX = 200

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}

// GET /api/admin/leads/[id]
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params
  try {
    const lead = await getLeadById(id)
    if (!lead) return NextResponse.json({ error: "Lead not found" }, { status: 404 })
    return NextResponse.json({ success: true, lead })
  } catch (err) {
    console.error(`[GET /api/admin/leads/${id}]`, err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load lead" },
      { status: 500 },
    )
  }
}

// PATCH /api/admin/leads/[id] — partial update. Server re-scores on every write.
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  // Validate status if provided
  if (body.status !== undefined) {
    if (typeof body.status !== "string" || !VALID_STATUSES.has(body.status)) {
      return NextResponse.json(
        { error: `status must be one of ${[...VALID_STATUSES].join(", ")}` },
        { status: 400 },
      )
    }
  }

  // Validate disqualified_reason if provided. `null` is allowed — the client
  // sends it to clear the reason when reactivating a lead.
  if (
    body.disqualified_reason !== undefined &&
    body.disqualified_reason !== null &&
    (typeof body.disqualified_reason !== "string" ||
      !VALID_DISQUALIFIED_REASONS.has(body.disqualified_reason))
  ) {
    return NextResponse.json(
      { error: `disqualified_reason must be one of ${[...VALID_DISQUALIFIED_REASONS].join(", ")}` },
      { status: 400 },
    )
  }

  // Validate the free-text "other" note. `null`/`""` clear it; otherwise a
  // trimmed string capped at DISQUALIFIED_NOTE_MAX chars.
  if (
    body.disqualified_reason_note !== undefined &&
    body.disqualified_reason_note !== null &&
    (typeof body.disqualified_reason_note !== "string" ||
      body.disqualified_reason_note.length > DISQUALIFIED_NOTE_MAX)
  ) {
    return NextResponse.json(
      { error: `disqualified_reason_note must be a string of at most ${DISQUALIFIED_NOTE_MAX} characters` },
      { status: 400 },
    )
  }

  // Whitelist updatable fields. Anything not on this list is ignored —
  // protects score, priority, breakdown, engagement counters, conversion
  // metadata, and timestamps from being client-set.
  const ALLOWED: Array<keyof LeadUpdateInput> = [
    "name",
    "company",
    "title",
    "email",
    "phone",
    "linkedin",
    "source",
    "industry",
    "location",
    "platform",
    "status",
    "assigned_to",
    "disqualified_reason",
    "disqualified_reason_note",
    "outreach_draft",
    "draft_generated_at",
    "last_contacted_at",
    "next_followup_date",
    "discovery_call_at",
    "tags",
    "notes",
  ]
  const patch: LeadUpdateInput = {}
  for (const key of ALLOWED) {
    if (key in body) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(patch as any)[key] = body[key]
    }
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "No updatable fields supplied" }, { status: 400 })
  }

  // Role matrix (security log ADM-5): crm_only and interns may edit any lead, but reassign only their own, so a delete
  // (own leads only) cannot be reached by taking a lead over.
  if ("assigned_to" in patch && !(await hasFullAdmin(auth.session))) {
    const current = await getLeadById(id)
    if (!current) return NextResponse.json({ error: "Lead not found" }, { status: 404 })
    if (changesAny(current as unknown as Record<string, unknown>, patch as Record<string, unknown>, LEAD_OWNER_FIELDS) &&
        !ownsRecord(await recordOwnerOf(auth.session), current.assigned_to, current.created_by)) {
      return NextResponse.json({ error: "Forbidden: you can reassign only your own leads" }, { status: 403 })
    }
  }

  // The cold-outreach gate's inputs are locked (master 5.3): no moving a lead
  // onto or off a cold source, and no editing a cold lead's country or
  // location. 403, like the send routes' jurisdiction refusals. Warm leads
  // keep full editing.
  if ("source" in patch || "location" in patch || "country" in patch) {
    const current = await getLeadById(id)
    if (!current) return NextResponse.json({ error: "Lead not found" }, { status: 404 })
    const refusal = coldGateEditRefusal(current, patch)
    if (refusal) {
      console.warn(`[PATCH /api/admin/leads/${id}] refused: ${refusal}`)
      return NextResponse.json({ error: refusal, code: "jurisdiction_locked" }, { status: 403 })
    }
  }

  try {
    // Log a discovery-call event when the date is newly set (drives the
    // Discovery stage + "Time to Discovery Call" velocity). Fetch prior value
    // only when the field is in play, so routine saves don't re-log.
    const priorDiscovery =
      "discovery_call_at" in patch ? (await getLeadById(id))?.discovery_call_at : undefined
    const lead = await updateLead(id, patch)
    if (patch.discovery_call_at && patch.discovery_call_at !== priorDiscovery) {
      await appendLeadActivity(id, {
        type: "discovery_scheduled",
        actor: auth.session.email,
        detail: `Discovery call set for ${patch.discovery_call_at}`,
      }).catch(() => {})
    }
    return NextResponse.json({ success: true, lead })
  } catch (err) {
    console.error(`[PATCH /api/admin/leads/${id}]`, err)
    const status = err instanceof Error && err.message.includes("not found") ? 404 : 500
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update lead" },
      { status },
    )
  }
}

// DELETE /api/admin/leads/[id]
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params
  try {
    const existing = await getLeadById(id)
    if (!existing) return NextResponse.json({ error: "Lead not found" }, { status: 404 })
    // Role matrix (security log ADM-5): full admins delete any lead; crm_only and interns only their own.
    if (!(await hasFullAdmin(auth.session)) && !ownsRecord(await recordOwnerOf(auth.session), existing.assigned_to, existing.created_by)) {
      return NextResponse.json({ error: "Forbidden: you can delete only your own leads" }, { status: 403 })
    }
    await deleteLead(id)
    // Undo the audience-side promotion backlink if this lead came from one, so
    // the source record returns to the audience as re-promotable.
    let clearedOrigin: string | null = null
    if (existing.origin_ref) {
      try {
        await clearAudienceBacklink(existing.origin_ref)
        clearedOrigin = existing.origin_ref.collection
      } catch (e) {
        console.error(
          `[DELETE /api/admin/leads/${id}] backlink clear failed for ${existing.origin_ref.collection}/${existing.origin_ref.id}:`,
          e,
        )
      }
    }
    return NextResponse.json({ success: true, clearedOrigin })
  } catch (err) {
    console.error(`[DELETE /api/admin/leads/${id}]`, err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to delete lead" },
      { status: 500 },
    )
  }
}

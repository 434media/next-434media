import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin, requireFullAdmin } from "@/lib/auth"
import { captureLeadFromProspecting } from "@/lib/firestore-leads"
import { listIcpCohorts } from "@/lib/firestore-icp-cohorts"
import type { ScoredPerson } from "@/lib/prospecting/scorer"
import { coldOutreachJurisdiction, scoreCandidate } from "@/lib/prospecting/scorer"
import { ApolloError, enrichPersonById } from "@/lib/prospecting/apollo"
import { decideApproval, type ApprovalDecision } from "@/lib/prospecting/approve-candidate"

// POST /api/admin/prospecting/approve
//
// Stage 5 — turn approved prospecting candidates into Leads.
//
// Body: { prompt: string, candidates: ScoredPerson[] }
//
// The body only names each candidate (its Apollo person id). Its score, email
// and countries are never trusted (M11, 2026-12-09 review). For each candidate:
//   - Skip early, without spending a credit, if the tray already excluded it
//     (score -1, or a non-US country in the body). These checks can only skip.
//   - Re-read the person from Apollo by id (one enrichment credit; on Basic+
//     this reveals the work email). The score, email and country come only from
//     that server-side record (lib/prospecting/approve-candidate.ts).
//   - Skip if the recomputed score is -1, or Apollo has no email (email is the
//     lead dedup key).
//   - Skip unless the person's or organization's country reads as the United
//     States (cold outbound is US-only, master 5.3; fails closed on a blank or
//     unknown country). The server-read country is stamped on the lead.
//   - Otherwise, capture via captureLeadFromProspecting() — handles dedup,
//     backfills missing fields on existing leads, tags with the prompt for
//     traceability. An existing warm lead becomes cold, with the server-read
//     country and location (cold wins, founder 2026-12-09).
//
// Returns per-candidate outcomes so the UI can surface partial successes
// (e.g. "5 created, 2 updated, 1 skipped: no email match"). `revealed` counts
// how many enrichment credits this approval spent.

export const runtime = "nodejs"
export const maxDuration = 60

const MAX_CANDIDATES = 50 // matches Stage 0 per-prompt result cap

interface ApproveBody {
  prompt: string
  candidates: ScoredPerson[]
}

interface ApprovalResult {
  apolloPersonId: string
  email: string | null
  leadId: string | null
  status: "created" | "updated" | "skipped" | "failed"
  reason?: string
}

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}

export async function POST(req: NextRequest) {
  const auth = await requireFullAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  let body: Partial<ApproveBody>
  try {
    body = (await req.json()) as Partial<ApproveBody>
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : ""
  const candidates = Array.isArray(body.candidates) ? body.candidates : []

  if (!prompt) {
    return NextResponse.json({ error: "prompt is required" }, { status: 400 })
  }
  if (candidates.length === 0) {
    return NextResponse.json({ error: "No candidates provided" }, { status: 400 })
  }
  if (candidates.length > MAX_CANDIDATES) {
    return NextResponse.json(
      {
        error: `Approve up to ${MAX_CANDIDATES} candidates per request. Split larger batches.`,
      },
      { status: 400 },
    )
  }

  const results: ApprovalResult[] = []
  let revealed = 0
  // The ICP cohorts the server scores against, read once for the batch.
  const cohorts = await listIcpCohorts()

  for (const candidate of candidates) {
    const personId = typeof candidate?.person?.id === "string" ? candidate.person.id : ""
    const claimedEmail = (candidate?.person?.email ?? "").trim().toLowerCase() || null

    // Cheap pre-filters on what the request claims. They can only skip a
    // candidate, never let one through, and they save the credit for one the
    // tray already excluded. Whatever lets a candidate through is read again
    // on the server below.
    if (candidate?.score === -1) {
      results.push({
        apolloPersonId: personId,
        email: claimedEmail,
        leadId: null,
        status: "skipped",
        reason: candidate.excluded || "Excluded by ICP filter",
      })
      continue
    }
    const claimed = candidate?.person ? coldOutreachJurisdiction(candidate.person, { blank: "pending" }) : null
    if (claimed && !claimed.allowed) {
      results.push({
        apolloPersonId: personId,
        email: claimedEmail,
        leadId: null,
        status: "skipped",
        reason: `Excluded: ${claimed.reason}`,
      })
      continue
    }

    // The decision reads only the server's record: the person re-read from
    // Apollo by id, the score recomputed, the email and country taken from it.
    // The allow-list is `isColdOutreachAllowed` in `lib/prospecting/scorer.ts`;
    // it fails closed. Wrapped so a mid-batch budget cap (or Apollo error)
    // skips just this candidate instead of failing the whole approval.
    let decision: ApprovalDecision
    try {
      decision = await decideApproval(
        { personId },
        {
          readPerson: async (id) => {
            const enriched = await enrichPersonById(id, { userEmail: auth.session.email, prompt })
            if (enriched) revealed++
            return enriched
          },
          score: (p) => scoreCandidate(p, {}, cohorts).score,
        },
      )
    } catch (err) {
      const reason =
        err instanceof ApolloError && err.code === "budget-exceeded"
          ? err.message
          : "Email reveal failed — see server logs"
      if (!(err instanceof ApolloError)) {
        console.error("[approve] email reveal errored:", err)
      }
      results.push({
        apolloPersonId: personId,
        email: null,
        leadId: null,
        status: "skipped",
        reason,
      })
      continue
    }

    if (decision.kind === "skip") {
      results.push({
        apolloPersonId: personId,
        email: decision.email,
        leadId: null,
        status: "skipped",
        reason: decision.reason,
      })
      continue
    }

    const { person, email } = decision
    const result = await captureLeadFromProspecting({
      email,
      firstName: person.first_name || "",
      lastName: person.last_name || undefined,
      title: person.title || undefined,
      company: person.organization?.name || "",
      linkedin: person.linkedin_url || undefined,
      city: person.city || person.organization?.city || undefined,
      state: person.state || person.organization?.state || undefined,
      country: decision.country,
      industry: person.organization?.industry || undefined,
      employeeCount: person.organization?.estimated_num_employees ?? undefined,
      annualRevenue: person.organization?.annual_revenue ?? undefined,
      prompt,
      apolloPersonId: personId || undefined,
      fitScore: decision.score,
      approvedBy: auth.session.email,
    })

    if (!result.leadId) {
      results.push({
        apolloPersonId: personId,
        email,
        leadId: null,
        status: "failed",
        reason: "Lead capture errored — see server logs",
      })
      continue
    }

    results.push({
      apolloPersonId: personId,
      email,
      leadId: result.leadId,
      status: result.created ? "created" : "updated",
    })
  }

  const created = results.filter((r) => r.status === "created").length
  const updated = results.filter((r) => r.status === "updated").length
  const skipped = results.filter((r) => r.status === "skipped").length
  const failed = results.filter((r) => r.status === "failed").length

  return NextResponse.json({
    success: true,
    submitted: candidates.length,
    created,
    updated,
    skipped,
    failed,
    revealed,
    results,
  })
}

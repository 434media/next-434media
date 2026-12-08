import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin, requireFullAdmin } from "@/lib/auth"
import { captureLeadFromProspecting } from "@/lib/firestore-leads"
import type { ScoredPerson } from "@/lib/prospecting/scorer"
import { coldOutreachJurisdiction } from "@/lib/prospecting/scorer"
import { ApolloError, enrichPersonById } from "@/lib/prospecting/apollo"
import type { ApolloPerson } from "@/lib/prospecting/apollo"

// POST /api/admin/prospecting/approve
//
// Stage 5 — turn approved prospecting candidates into Leads.
//
// Body: { prompt: string, candidates: ScoredPerson[] }
//
// For each candidate:
//   - Skip if score === -1 (hard-excluded by ICP — never approvable)
//   - Reveal email if missing: api_search never returns emails, so we spend
//     one enrichment credit per candidate to reveal the work email by Apollo
//     id (Basic+ plan). Email is the lead dedup key, so without it we can't
//     create a lead.
//   - Skip if still no email after reveal (Apollo had no match)
//   - Skip unless the person's or organization's country reads as the United
//     States (cold outbound is US-only, master 5.3; fails closed on a blank or
//     unknown country). The confirmed country is stamped on the lead.
//   - Otherwise, capture via captureLeadFromProspecting() — handles dedup,
//     backfills missing fields on existing leads, tags with the prompt for
//     traceability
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

  for (const candidate of candidates) {
    const personId = candidate.person?.id ?? ""
    let person: ApolloPerson = candidate.person
    let email = (person?.email ?? "").trim().toLowerCase() || null

    // Hard-excluded → never approvable (ICP rule).
    if (candidate.score === -1) {
      results.push({
        apolloPersonId: personId,
        email,
        leadId: null,
        status: "skipped",
        reason: candidate.excluded || "Excluded by ICP filter",
      })
      continue
    }

    // Defense-in-depth — even if the scorer let this through (the country
    // changed since scoring, or the request bypassed the UI), block any non-US
    // or unreadable country before spending a reveal credit. A blank country is
    // let through to the reveal, which usually fills it; the strict gate below
    // runs before capture either way. The allow-list is the single source:
    // `isColdOutreachAllowed` in `lib/prospecting/scorer.ts`.
    const jurisdiction = coldOutreachJurisdiction(person, { blank: "pending" })
    if (!jurisdiction.allowed) {
      results.push({
        apolloPersonId: personId,
        email,
        leadId: null,
        status: "skipped",
        reason: `Excluded: ${jurisdiction.reason}`,
      })
      continue
    }

    // Email reveal — api_search never returns email addresses, so if we don't
    // have one yet, spend one enrichment credit to reveal the work email by
    // Apollo person id. Wrapped so a mid-batch budget cap (or Apollo error)
    // skips just this candidate instead of failing the whole approval.
    if (!email && personId) {
      try {
        const enriched = await enrichPersonById(personId, {
          userEmail: auth.session.email,
          prompt,
        })
        if (enriched) {
          revealed++
          // Prefer revealed fields; keep search fields Apollo omitted on match.
          person = {
            ...person,
            ...enriched,
            organization: {
              ...(person.organization ?? {}),
              ...(enriched.organization ?? {}),
            },
          }
          email = (person.email ?? "").trim().toLowerCase() || null

          // Revealed data may carry a country the search response lacked;
          // the strict gate before capture below reads it.
        }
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
    }

    // Still no email → can't dedupe → can't create. On Basic this means
    // Apollo simply had no email on file for this person.
    if (!email) {
      results.push({
        apolloPersonId: personId,
        email: null,
        leadId: null,
        status: "skipped",
        reason: "No email found for this contact (Apollo returned no match on reveal)",
      })
      continue
    }

    // Strict jurisdiction gate before capture (fails closed): the person's or
    // organization's country must read as the United States. A contact whose
    // country is still unknown after the reveal is not captured.
    const confirmed = coldOutreachJurisdiction(person)
    if (!confirmed.allowed) {
      results.push({
        apolloPersonId: personId,
        email,
        leadId: null,
        status: "skipped",
        reason: `Excluded: ${confirmed.reason}`,
      })
      continue
    }

    const result = await captureLeadFromProspecting({
      email,
      firstName: person.first_name || "",
      lastName: person.last_name || undefined,
      title: person.title || undefined,
      company: person.organization?.name || "",
      linkedin: person.linkedin_url || undefined,
      city: person.city || person.organization?.city || undefined,
      state: person.state || person.organization?.state || undefined,
      country: confirmed.country,
      industry: person.organization?.industry || undefined,
      employeeCount: person.organization?.estimated_num_employees ?? undefined,
      annualRevenue: person.organization?.annual_revenue ?? undefined,
      prompt,
      apolloPersonId: personId || undefined,
      fitScore: candidate.score,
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

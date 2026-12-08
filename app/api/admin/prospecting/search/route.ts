import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin, requireFullAdmin } from "@/lib/auth"
import {
  searchByFilters,
  ApolloError,
  getCreditsUsedThisProcess,
} from "@/lib/prospecting/apollo"
import type { ApolloSearchFilters } from "@/lib/prospecting/apollo"
import { translatePromptToFilters } from "@/lib/prospecting/translator"
import { listIcpCohorts } from "@/lib/firestore-icp-cohorts"
import {
  scoreCandidates,
  DEFAULT_FIT_THRESHOLD,
} from "@/lib/prospecting/scorer"

// POST /api/admin/prospecting/search
//
// Stage 4 — orchestrator that chains the three pieces built in Stages 1–3:
//   1. Translate the rep's free-form prompt → ApolloSearchFilters (LLM)
//   2. Search Apollo with those filters (1 credit per result)
//   3. Score each candidate against the ICP (pure function)
//
// If the translator flags the prompt as ambiguous (e.g. "CBG" could be
// cannabis or consumer brand goods), we return early WITHOUT calling Apollo
// — burning credits on a query the rep needs to clarify is wasteful.
//
// Auth-gated to admins. The actual approval-into-leads-queue flow lives in
// Stage 5; this route returns scored candidates only.

export const runtime = "nodejs"
export const maxDuration = 60

const PER_PAGE_DEFAULT = 10 // Lowered from 25 for QA cost control (see prospect page).
const PER_PAGE_MAX = 50 // Stage 0 cap; controls cost per query.

interface SearchRequestBody {
  prompt?: string
  /**
   * Pre-built / rep-edited filters. When present, we skip translation entirely
   * (no LLM call, no ambiguity gate) and search Apollo with these directly —
   * this backs the "edit filters before search" + archetype-preset flows.
   */
  filters?: ApolloSearchFilters
  perPage?: number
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

  let body: Partial<SearchRequestBody>
  try {
    body = (await req.json()) as Partial<SearchRequestBody>
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : ""
  const providedFilters =
    body.filters && typeof body.filters === "object" ? body.filters : null
  if (!prompt && !providedFilters) {
    return NextResponse.json(
      { error: "prompt or filters required" },
      { status: 400 },
    )
  }

  // Cap per_page — protects against accidentally requesting 1000 results
  // and burning a month of credits in one click.
  const requestedPerPage = typeof body.perPage === "number" ? body.perPage : PER_PAGE_DEFAULT
  const perPage = Math.max(1, Math.min(PER_PAGE_MAX, requestedPerPage))

  // ── 1. Resolve filters ──
  // Two paths: rep-edited/preset filters skip translation entirely; a raw
  // prompt goes through the LLM translator (which may flag ambiguity).
  let baseFilters: ApolloSearchFilters
  let reasoning: string
  if (providedFilters) {
    // Drop any client-supplied pagination — we set our own capped values below.
    baseFilters = { ...providedFilters }
    delete baseFilters.page
    delete baseFilters.per_page
    reasoning = prompt
      ? `Searched with edited filters (from: "${prompt}")`
      : "Searched with manually set filters"
  } else {
    let translation
    try {
      translation = await translatePromptToFilters(prompt)
    } catch (err) {
      return surfaceError(err, "anthropic")
    }
    // Bail early on ambiguous prompts (no Apollo credits burned).
    if (translation.ambiguityNote) {
      return NextResponse.json({
        success: true,
        ambiguous: true,
        prompt,
        reasoning: translation.reasoning,
        ambiguityNote: translation.ambiguityNote,
      })
    }
    baseFilters = translation.filters
    reasoning = translation.reasoning
  }

  // ── 2. Search Apollo ──
  // Pass context so the wrapper runs the budget check + writes the
  // persistent credit log entry. userEmail is the per-user cap key; prompt
  // is logged for cost-spike debugging.
  const filters = { ...baseFilters, per_page: perPage, page: 1 }
  let searchResult
  try {
    searchResult = await searchByFilters(filters, {
      userEmail: auth.session.email,
      prompt: prompt || "(manual filters)",
    })
  } catch (err) {
    return surfaceError(err, "apollo")
  }

  // ── 3. Score ──
  const candidates = scoreCandidates(searchResult.people, filters, await listIcpCohorts())

  return NextResponse.json({
    success: true,
    ambiguous: false,
    prompt,
    reasoning,
    filters,
    candidates,
    page: searchResult.page,
    perPage: searchResult.perPage,
    totalEntries: searchResult.totalEntries,
    threshold: DEFAULT_FIT_THRESHOLD,
    creditsUsedThisProcess: getCreditsUsedThisProcess(),
  })
}

/**
 * Map errors from translator (Anthropic) or wrapper (Apollo) into clean
 * JSON responses with structured codes the UI can branch on. Mirrors the
 * pretty-print pattern in the test endpoint.
 */
function surfaceError(err: unknown, defaultSource: "anthropic" | "apollo") {
  if (err instanceof ApolloError) {
    return NextResponse.json(
      {
        error: err.message,
        source: "apollo",
        code: err.code,
        apolloStatus: err.status,
      },
      { status: err.status === 0 ? 500 : err.status },
    )
  }
  if (err instanceof Error) {
    // Anthropic SDK throws "<status> {json}" — extract the inner message.
    const anthropicMatch = err.message.match(/^(\d{3}) (\{.*\})$/s)
    if (anthropicMatch) {
      try {
        const inner = JSON.parse(anthropicMatch[2])
        const innerMessage =
          inner?.error?.message || inner?.message || err.message
        return NextResponse.json(
          {
            error: innerMessage,
            source: "anthropic",
            status: Number(anthropicMatch[1]),
          },
          { status: Number(anthropicMatch[1]) },
        )
      } catch {
        /* fall through */
      }
    }
    return NextResponse.json(
      { error: err.message, source: defaultSource },
      { status: 500 },
    )
  }
  return NextResponse.json(
    { error: "Unexpected error", source: defaultSource },
    { status: 500 },
  )
}

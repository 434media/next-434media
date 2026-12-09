import { NextResponse, after } from "next/server"
import type { NextRequest } from "next/server"
import { getSession, isAuthorizedAdmin, requireFullAdmin } from "@/lib/auth"
import { generateAsset } from "@/lib/ai-generate"
import { isCuratedModel, curatedKind, curatedModel, videoConstraints, getGatewayModels, assetCostFor, assetEstimateUsd, isVideoModel } from "@/lib/ai-gateway-models"
import {
  createGenerationJob,
  getGenerationJob,
  finishGenerationJob,
} from "@/lib/firestore-generation-jobs"
import { createAsset } from "@/lib/firestore-assets"
import { ASSET_COST_KIND } from "@/lib/spend-caps"
import { reserveMonthCap, settleMonthCap } from "@/lib/spend-caps-server"
import { failureMayBeBilled } from "@/lib/spend-holds"
import { withTask } from "@/lib/engine/task-context"

// Decoupled AI generation — does NOT create a content post. Produces an Asset
// the caller can download or attach wherever (content post, and later blog/feed).
//
// POST  { modelId, prompt, image_url?, aspect_ratio?, duration? }
//   image → synchronous: returns { asset }.
//   video → returns { jobId, status: "pending" }; generation runs in after()
//           and writes the result to the job. Client polls GET ?jobId=.
// GET   ?jobId=<id> → { status, asset?, error? }
//
// Spend guards (founder, 2026-11-18; lib/spend-caps.ts). The panel asks Canva first; this route is the paid path.
// Image and video share a $10 monthly cap, checked before the call: at or over it, or when the spend cannot be read,
// nothing is generated. The check holds the call's estimate in the same transaction (lib/spend-holds.ts; review
// 2026-12-09, M10), so concurrent requests see each other's estimates and cannot all pass; the hold is settled once the
// cost is recorded or the call ends without one. A video needs `confirmedVideo: true` (the panel's second confirm). Every model stays available.
// The cost is recorded under the kind `asset-generate`: a language-model image (Nano Banana) by the engine guard,
// with what the Gateway billed; a dedicated image or video model, which the guard does not see, by its estimate here,
// once it succeeds, or once it fails in a way that may still have been billed (failureMayBeBilled).

export const runtime = "nodejs"
// Video generation runs in the after() callback below, which is bounded by this
// ceiling. It must stay above VIDEO_TIMEOUT_MS in lib/ai-generate.ts (10 min) so
// that abort fires *first* and the catch can mark the job failed — if the
// platform kills the function first, nothing writes the failure and the job is
// stranded pending (backstopped by STALE_PENDING_MS in
// lib/firestore-generation-jobs.ts). A 30s Seedance clip can run for minutes.
export const maxDuration = 800

// Superset of every aspect any curated model accepts (used to validate the
// incoming value before per-model coercion). 21:9 is Seedance-only.
const ALLOWED_ASPECTS = ["1:1", "4:5", "16:9", "9:16", "4:3", "3:4", "21:9"] as const
type AllowedAspect = (typeof ALLOWED_ASPECTS)[number]

interface GenerateBody {
  modelId?: string
  prompt?: string
  /** Single source image (legacy; image-to-video). */
  image_url?: string
  /** Reference/input images for edit + remix (image models) or i2v source. */
  image_urls?: string[]
  aspect_ratio?: string
  duration?: number
  /** A video's second confirm, from the panel. */
  confirmedVideo?: boolean
}

/**
 * Records a dedicated image or video model's estimated cost against the month (the guard records language-model
 * images itself). Production only, as the guard records; never throws.
 */
async function recordAssetCost(task: string, modelId: string, usd: number): Promise<void> {
  if (curatedModel(modelId)?.viaLanguage) return
  const rec = { at: new Date().toISOString(), task, kind: ASSET_COST_KIND, property: "434", model: modelId, tokens: {}, listUsd: usd, usd }
  if (process.env.VERCEL_ENV !== "production") return console.info("[engine:cost]", JSON.stringify(rec))
  const { recordCallCost } = await import("@/lib/engine/cost-ledger")
  await recordCallCost(rec)
}

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}

// GET — poll a video job.
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireAdmin()
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const jobId = req.nextUrl.searchParams.get("jobId")
  if (!jobId) return NextResponse.json({ error: "jobId is required" }, { status: 400 })

  const job = await getGenerationJob(jobId)
  if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 })

  return NextResponse.json({
    success: true,
    status: job.status,
    asset: job.asset ?? null,
    error: job.error ?? null,
  })
}

// POST — start a generation.
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireFullAdmin()
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  let body: GenerateBody
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const modelId = body.modelId ?? ""
  const kind = curatedKind(modelId)
  if (!isCuratedModel(modelId) || !kind) {
    return NextResponse.json(
      { error: "Unknown or unsupported model. Pick one from the list." },
      { status: 400 },
    )
  }
  const prompt = (body.prompt ?? "").trim()
  if (!prompt) {
    return NextResponse.json({ error: "A prompt is required" }, { status: 400 })
  }
  // Collect reference images from either field; trim, drop empties, cap at 4.
  const sourceImageUrls = [...(body.image_urls ?? []), body.image_url ?? ""]
    .map((u) => (typeof u === "string" ? u.trim() : ""))
    .filter(Boolean)
    .slice(0, 4)
  let aspectRatio = ALLOWED_ASPECTS.includes(body.aspect_ratio?.trim() as AllowedAspect)
    ? (body.aspect_ratio!.trim() as AllowedAspect)
    : undefined
  let duration = typeof body.duration === "number" && body.duration > 0 ? body.duration : undefined

  // Backstop: a video model with curated constraints must only ever receive an
  // aspect/duration it supports. Coerce out-of-range values to the model's
  // default (rather than failing) so a stale client can't send Veo "1:1 / 10s"
  // and trip an opaque upstream rejection. The picker prevents this in the UI;
  // this guarantees it server-side too.
  const vc = kind === "video" ? videoConstraints(modelId) : null
  if (vc) {
    if (!aspectRatio || !vc.aspectRatios.includes(aspectRatio)) {
      if (aspectRatio) console.warn(`[generate-asset] ${modelId}: aspect "${aspectRatio}" unsupported → ${vc.aspectRatios[0]}`)
      aspectRatio = vc.aspectRatios[0] as AllowedAspect
    }
    if (vc.durations && vc.durations.length > 0) {
      if (!duration || !vc.durations.includes(duration)) {
        if (duration) console.warn(`[generate-asset] ${modelId}: duration "${duration}" unsupported → ${vc.durations[0]}`)
        duration = vc.durations[0]
      }
    } else if (vc.durationRange) {
      const { min, max, default: def } = vc.durationRange
      if (!duration || duration < min || duration > max) {
        if (duration) console.warn(`[generate-asset] ${modelId}: duration "${duration}" out of ${min}–${max}s → ${def}`)
        duration = def
      } else {
        // A range is expressed continuously but every model in it accepts whole
        // seconds only, so an in-range 7.5 would pass this gate and then be
        // silently dropped upstream. Round instead.
        duration = Math.round(duration)
      }
    }
  }

  // Video asks twice (founder, 2026-11-18): the panel sends this only after its second confirm.
  if (isVideoModel(modelId) && body.confirmedVideo !== true) {
    return NextResponse.json({ error: "Video needs a second confirm.", code: "confirm-video" }, { status: 409 })
  }
  const live = (await getGatewayModels().catch(() => [])).find((m) => m.id === modelId)
  const estimateUsd = assetEstimateUsd(live?.cost ?? assetCostFor(undefined, kind), duration)
  // The month's cap, before any call, with this call's estimate held (fails closed).
  const holdId = crypto.randomUUID()
  const cap = await reserveMonthCap("asset-generate", holdId, estimateUsd)
  if (!cap.ok) {
    return NextResponse.json({ error: cap.message, code: cap.code, month: { spentUsd: cap.spentUsd, capUsd: cap.capUsd } }, { status: cap.code === "monthly-cap" ? 429 : 503 })
  }

  const createdBy = auth.session.name || auth.session.email

  // ── Image: synchronous — persist to the library + return the asset. ──
  if (kind === "image") {
    const task = `asset:${holdId}`
    let result: Awaited<ReturnType<typeof generateAsset>>
    try {
      result = await withTask({ task, kind: ASSET_COST_KIND, property: "434" }, () => generateAsset({ modelId, prompt, sourceImageUrls, aspectRatio }))
      if (result.ok || failureMayBeBilled(result.status)) await recordAssetCost(task, modelId, estimateUsd)
    } catch (err) {
      await recordAssetCost(task, modelId, estimateUsd)
      throw err
    } finally {
      await settleMonthCap("asset-generate", holdId)
    }
    if (!result.ok) {
      const code =
        result.status === 402 ? "out_of_credits" : result.status === 429 ? "rate_limited" : undefined
      return NextResponse.json({ error: result.error, code }, { status: result.status })
    }
    // Library persistence is best-effort — never fail the generation over it.
    await createAsset({ asset: result.asset, created_by: createdBy }).catch((err) =>
      console.error("[generate-asset] library save failed:", err),
    )
    return NextResponse.json({ success: true, asset: result.asset })
  }

  // ── Video: create a job, generate after the response, client polls. ──
  let job
  try {
    job = await createGenerationJob({
      kind: "video",
      model: modelId,
      prompt,
      created_by: createdBy,
    })
  } catch (err) {
    console.error("[generate-asset] create job failed:", err)
    await settleMonthCap("asset-generate", holdId)
    return NextResponse.json({ error: "Failed to start generation" }, { status: 500 })
  }

  after(async () => {
    const task = `asset:${job.id}`
    // Recorded once: on success, on a failure that may have been billed, or when the run throws before either.
    let recorded = false
    const record = async () => {
      if (recorded) return
      recorded = true
      await recordAssetCost(task, modelId, estimateUsd)
    }
    try {
      const result = await withTask({ task, kind: ASSET_COST_KIND, property: "434" }, () => generateAsset({ modelId, prompt, sourceImageUrls, aspectRatio, duration }))
      if (result.ok || failureMayBeBilled(result.status)) await record()
      if (result.ok) {
        // Persist to the library, then mark the job complete.
        await createAsset({ asset: result.asset, created_by: createdBy }).catch((err) =>
          console.error("[generate-asset] library save failed:", err),
        )
        await finishGenerationJob(job.id, { asset: result.asset })
      } else {
        await finishGenerationJob(job.id, { error: result.error })
      }
    } catch (err) {
      console.error(`[generate-asset] video after() failed for job ${job.id}:`, err)
      await record().catch(() => {})
      await finishGenerationJob(job.id, { error: "Generation failed" }).catch(() => {})
    } finally {
      await settleMonthCap("asset-generate", holdId)
    }
  })

  return NextResponse.json({ success: true, jobId: job.id, status: "pending" })
}

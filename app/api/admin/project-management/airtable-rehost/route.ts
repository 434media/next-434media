import { NextResponse, type NextRequest } from "next/server"
import { requireFounder } from "@/lib/founder-guard"
import { AirtableError } from "@/lib/airtable-rehost/airtable"
import { PM_READ_TOKEN_ENV } from "@/lib/airtable-rehost/plan"
import { dryRun, RehostRefusal, writeBatch } from "@/lib/airtable-rehost/run"
import { airtableToken, rehostDeps, setRehostSwitch } from "@/lib/airtable-rehost/server"

/**
 * POST /api/admin/project-management/airtable-rehost — TSK-78, founder only, one-shot: moves the PM files that live only
 * in Airtable to the admin's Blob store before the workspace drops to Free (2027-01-09). Deleted, with its variable, once
 * the run is verified.
 *
 * Body `{ mode }`:
 * - `"dry"` (with optional `hold`, `include` and `attach`, lists of Airtable attachment ids): reads only. Counts, bytes,
 *   shared files, drops, unmatched links and the exception list for Drive. Its one write is its own report record, whose
 *   id it returns. `attach` names unreferenced files on vendor records to keep: each becomes an upload that the write run
 *   appends to the vendor's `attachments`; an id that is not one answers 400 with `refused`, and nothing is stored. The
 *   exception rules still apply to an attached file, and `hold` must be repeated on every dry run that should keep it.
 * - `"write"` with `dryRunId` (and optional `limit`, default 20, at most 50): moves the next batch of that dry run's files.
 *   Re-run until `remaining` is 0. Production only.
 * - `"stop"` / `"resume"`: the run's own kill switch, read before every file. The agents' Stop all stops it too.
 *
 * Without AIRTABLE_PM_READ_TOKEN the route answers 503: removing the variable turns it off. Nothing is deleted from
 * Airtable, and nothing here deletes from Blob.
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const WHERE = "POST /api/admin/project-management/airtable-rehost"
/** Stop starting new files this long into the call, so the last one finishes inside maxDuration. */
const BUDGET_MS = 40_000
const ATTACHMENT_ID = /^att[A-Za-z0-9]{14}$/

function ids(v: unknown): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 2000 || !v.every((x) => typeof x === "string" && ATTACHMENT_ID.test(x))) return null
  return v as string[]
}

export async function POST(req: NextRequest) {
  const auth = await requireFounder(WHERE)
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const started = Date.now()

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const mode = body?.mode

  if (mode === "stop" || mode === "resume") {
    try {
      await setRehostSwitch(mode === "stop", auth.session.email)
      return NextResponse.json({ stopped: mode === "stop" })
    } catch (e) {
      console.error(`[${WHERE}] switch write failed:`, e)
      return NextResponse.json({ error: "Could not set the switch" }, { status: 500 })
    }
  }
  if (mode !== "dry" && mode !== "write") {
    return NextResponse.json({ error: 'mode must be "dry", "write", "stop" or "resume"' }, { status: 400 })
  }

  const token = airtableToken()
  if (!token) return NextResponse.json({ error: `${PM_READ_TOKEN_ENV} is not set: the re-host is off` }, { status: 503 })

  try {
    if (mode === "dry") {
      const hold = ids(body.hold)
      const include = ids(body.include)
      const attach = ids(body.attach)
      if (!hold || !include || !attach) {
        return NextResponse.json({ error: "hold, include and attach are lists of Airtable attachment ids" }, { status: 400 })
      }
      const report = await dryRun(rehostDeps(token), { by: auth.session.email, hold, include, attach })
      return NextResponse.json(report)
    }

    if (process.env.VERCEL_ENV !== "production") {
      return NextResponse.json({ error: "The write run runs on Production only" }, { status: 409 })
    }
    const dryRunId = typeof body.dryRunId === "string" ? body.dryRunId : ""
    const limit = body.limit === undefined ? 20 : Number(body.limit)
    if (!dryRunId || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      return NextResponse.json({ error: "write needs dryRunId, and limit between 1 and 50" }, { status: 400 })
    }
    const report = await writeBatch(rehostDeps(token), { dryRunId, by: auth.session.email, limit, deadline: started + BUDGET_MS })
    return NextResponse.json(report)
  } catch (e) {
    if (e instanceof RehostRefusal) return NextResponse.json({ error: e.message, ...e.details }, { status: e.status })
    if (e instanceof AirtableError) {
      console.error(`[${WHERE}] Airtable:`, e.message)
      return NextResponse.json({ error: e.message }, { status: 502 })
    }
    console.error(`[${WHERE}] failed:`, e)
    return NextResponse.json({ error: "The re-host failed; see the function log" }, { status: 500 })
  }
}

import { NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin } from "@/lib/auth"
import { requireFounder } from "@/lib/founder-guard"
import { parseSkip } from "@/lib/pilot-migration"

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

/**
 * Polí slice 4b: the pilot's open tasks into the CRM's To do (lib/pilot-migration*.ts). Founder only.
 * POST { mode: "dry-run", skip?: string[] } → counts, what would be created, unmapped tasks, likely duplicates. No write.
 * POST { mode: "write", skip?: string[] }   → creates them in one transaction, with one ledger task for the run.
 * POST { mode: "rollback" }                 → puts away migrated tasks nobody has edited since.
 * On a preview the writes land in the staging store, and the pilot is usually unreadable (502).
 */
export async function POST(req: Request) {
  const admin = await requireAdmin()
  if ("error" in admin) return NextResponse.json({ error: admin.error }, { status: admin.status })
  const auth = await requireFounder("POST /api/admin/pilot-migration")
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  let body: { mode?: unknown; skip?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const mode = body.mode
  if (mode !== "dry-run" && mode !== "write" && mode !== "rollback") return NextResponse.json({ error: 'mode is "dry-run", "write" or "rollback"' }, { status: 400 })
  const skip = parseSkip(body.skip)
  if (!skip) return NextResponse.json({ error: "skip is a list of pilot task ids" }, { status: 400 })

  const server = await import("@/lib/pilot-migration-server")
  let deps
  try {
    deps = await server.livePilotDeps()
  } catch (e) {
    console.error("[POST /api/admin/pilot-migration] setup", e)
    return NextResponse.json({ error: "The migration could not start" }, { status: 500 })
  }

  if (mode === "rollback") {
    try {
      return NextResponse.json({ mode, ...(await server.rollbackMigration(deps)) })
    } catch (e) {
      console.error("[POST /api/admin/pilot-migration] rollback", e)
      return NextResponse.json({ error: "The rollback failed; nothing was changed" }, { status: 500 })
    }
  }

  // The pilot is an upstream: a failed read is a 502, distinct from our own store failing.
  const pilot = deps.readPilot
  let pilotRead: Awaited<ReturnType<typeof pilot>>
  try {
    pilotRead = await pilot()
  } catch (e) {
    console.error("[POST /api/admin/pilot-migration] pilot read", e instanceof Error ? e.message : e)
    return NextResponse.json({ error: "The pilot's tasks could not be read" }, { status: 502 })
  }
  deps = { ...deps, readPilot: async () => pilotRead }

  try {
    if (mode === "dry-run") return NextResponse.json({ mode, ...(await server.dryRun(deps, skip)) })
    const out = await server.writeMigration(deps, skip)
    try {
      const { invalidateCache } = await import("@/lib/firestore-crm")
      invalidateCache()
    } catch {
      // the list cache expires on its own in 30 s
    }
    return NextResponse.json({ mode, ...out })
  } catch (e) {
    if (e instanceof server.MigrationRefused) return NextResponse.json({ error: e.message, code: e.code }, { status: 400 })
    console.error(`[POST /api/admin/pilot-migration] ${mode}`, e)
    return NextResponse.json({ error: "The migration failed; nothing was written" }, { status: 500 })
  }
}

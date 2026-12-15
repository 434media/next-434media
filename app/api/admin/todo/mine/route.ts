import { NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth"

export const runtime = "nodejs"

/**
 * GET /api/admin/todo/mine: Mine on To do, the signed-in person's own open tasks from `crm_tasks`, whoever opened
 * them (founder, 2026-12-08: "Approve"; To do = one work area). Any admin, for their own tasks only. Read fresh.
 */
export async function GET() {
  const auth = await requireAdmin()
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    const [{ readAssignedTasks }, { viewerOf }] = await Promise.all([import("@/lib/core-model/mine-server"), import("@/lib/core-model/route-helpers")])
    const founder = (await viewerOf(auth.session)).founder === true
    return NextResponse.json(await readAssignedTasks(auth.session.email, new Date(), { founder }))
  } catch (e) {
    console.error("[GET /api/admin/todo/mine]", e)
    return NextResponse.json({ error: "Your tasks could not be read" }, { status: 500 })
  }
}

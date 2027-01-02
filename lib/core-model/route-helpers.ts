// Shared by the core model's admin routes (app/api/admin/core/**): who is viewing, and the error contract.

import { NextResponse } from "next/server"
import { isCrmSuperAdmin, type User } from "@/lib/auth"
import { founderDecision, founderEmails } from "@/lib/founder-guard"
import type { Viewer } from "./read"
import { CoreRuleError, DuplicateError, duplicateAnswer } from "./service"

/**
 * Who is viewing. `founder` comes from the founder guard (ADMIN_FOUNDER_EMAIL and a verified sign-in), never from a
 * role, so no one can be granted the `private` tier from inside the admin.
 */
export async function viewerOf(session: User): Promise<Viewer> {
  return {
    role: session.role ?? null,
    superAdmin: await isCrmSuperAdmin(session.email),
    founder: founderDecision(session, founderEmails()).allowed,
  }
}

/** The CRM holds business contacts only (TSK-217). An old personal record stays the founder's alone; none is made. */
export const NO_PERSONAL = "The CRM keeps business contacts only. Nothing was saved."

/**
 * 400/404/409/502 for a broken rule, 409 for a duplicate, 500 for anything else. A duplicate names the record that holds
 * the email or website only when `session` is given and may see it (`duplicateAnswer`).
 */
export async function coreErrorResponse(label: string, err: unknown, session?: User) {
  if (err instanceof DuplicateError) {
    const { firestoreCoreStore } = await import("./firestore-store")
    const viewer = session ? await viewerOf(session).catch(() => null) : null
    const answer = await duplicateAnswer(firestoreCoreStore, err, viewer).catch((e: unknown) => {
      console.error(`[${label}] the record holding a duplicate could not be read:`, e instanceof Error ? e.name : "unknown")
      return duplicateAnswer(firestoreCoreStore, err, null)
    })
    return NextResponse.json(answer, { status: 409 })
  }
  if (err instanceof CoreRuleError) {
    if (err.status === 502) console.error(`[${label}]`, err.message)
    return NextResponse.json(err.code ? { error: err.message, code: err.code } : { error: err.message }, { status: err.status })
  }
  console.error(`[${label}]`, err)
  return NextResponse.json({ error: "Failed to save" }, { status: 500 })
}

export async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json()
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export const optString = (v: unknown, max = 500): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined

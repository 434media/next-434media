import { NextResponse } from "next/server"
import { requireSecret } from "@/lib/require-secret"
import { isEmailShape } from "@/lib/email-shape"
import { sendWelcomeEmail } from "@/lib/welcome-email"
import type { WelcomeBrand } from "@/lib/email-templates/welcome"

/**
 * POST /api/public/welcome — the sign-up welcome for the brand sites that are not on 434media.com (SP-7).
 *
 * Server to server only: the AMPD Project, Salute to Troops and TXMX Boxing sites call it from their own newsletter
 * routes, after their BotID check, their format check and their own write of the sign-up. No browser calls it, so it
 * has no BotID check of its own; it is gated by its own key, WELCOME_EMAIL_API_KEY, in the `x-api-key` header, which
 * fails closed (503) when unset in production. The key opens nothing but this one send.
 *
 * Body: { "email": "fan@example.com", "brand": "ampd" | "salutetotroops" | "txmx" | "txmxfan" }
 * ("txmxfan" is a new TXMX Boxing fan account, worded as an account, not a list sign-up.)
 *
 * The send itself is lib/welcome-email.ts: suppression, one welcome per brand per address, the signed unsubscribe
 * link. A repeat call for the same address sends nothing, so a leaked key can at most send each address one welcome
 * per brand. The answer never says whether an address was suppressed or already welcomed.
 */

const REMOTE_BRANDS: readonly WelcomeBrand[] = ["ampd", "salutetotroops", "txmx", "txmxfan"]

export async function POST(request: Request) {
  const denied = requireSecret(request, "WELCOME_EMAIL_API_KEY", { where: "Welcome email" })
  if (denied) return denied

  const length = Number(request.headers.get("content-length") ?? 0)
  if (length > 2048) return NextResponse.json({ error: "Request too large" }, { status: 413 })

  const body = (await request.json().catch(() => null)) as { email?: unknown; brand?: unknown } | null
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
  const brand = REMOTE_BRANDS.find((b) => b === body?.brand)
  if (!brand) return NextResponse.json({ error: "Unknown brand" }, { status: 400 })
  if (!isEmailShape(email)) return NextResponse.json({ error: "Valid email is required" }, { status: 400 })

  const outcome = await sendWelcomeEmail({ email, brand })
  if (outcome === "failed") return NextResponse.json({ ok: false }, { status: 502 })
  return NextResponse.json({ ok: true })
}

import { NextResponse, type NextRequest } from "next/server"
import { crossSiteRefused } from "@/lib/fetch-metadata"
import { clearTravelSession } from "@/lib/travel/auth"

export async function POST(request: NextRequest) {
  // A form on another site can post here; it must not sign anyone out (as in /api/auth/signout).
  if (crossSiteRefused(request.headers)) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  await clearTravelSession()
  return NextResponse.redirect(new URL("/travel/sign-in", request.nextUrl.origin), 303)
}

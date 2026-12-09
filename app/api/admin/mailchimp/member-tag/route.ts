import { type NextRequest, NextResponse } from "next/server"
import { requireFullAdmin } from "@/lib/auth"
import { toggleMailchimpMemberTag } from "@/lib/mailchimp-analytics"
import { memberTagRefusal } from "@/lib/mailchimp-tags"
import { getDefaultAudienceId } from "@/lib/mailchimp-config"

export const runtime = "nodejs"
export const maxDuration = 30

interface TagBody {
  audienceId?: string
  email?: string
  tagName?: string
  state?: "active" | "inactive"
}

// POST /api/admin/mailchimp/member-tag
//
// Toggle a single tag on a member. Body: { audienceId, email, tagName, state }.
// state="active" adds the tag, "inactive" removes it. Only in the one 434 Media
// audience, and only a canonical tag may be added (memberTagRefusal; review
// 2026-12-09, M4).
export async function POST(request: NextRequest) {
  const auth = await requireFullAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  let body: TagBody
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const audienceId = typeof body.audienceId === "string" ? body.audienceId.trim() : ""
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : ""
  const tagName = typeof body.tagName === "string" ? body.tagName.trim() : ""
  const state = body.state === "inactive" ? "inactive" : "active"

  if (!audienceId) return NextResponse.json({ error: "audienceId is required" }, { status: 400 })
  if (!email || !email.includes("@")) return NextResponse.json({ error: "Valid email is required" }, { status: 400 })
  if (!tagName) return NextResponse.json({ error: "tagName is required" }, { status: 400 })
  const refusal = memberTagRefusal({ audienceId, tagName, state }, getDefaultAudienceId())
  if (refusal) return NextResponse.json({ error: refusal }, { status: 400 })

  try {
    await toggleMailchimpMemberTag({ audienceId, email, tagName, state })
    return NextResponse.json({ success: true })
  } catch (err) {
    console.error("[POST /admin/mailchimp/member-tag]", err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update tag" },
      { status: 500 },
    )
  }
}

import { NextResponse, type NextRequest } from 'next/server'
import { clearSession } from '@/lib/auth'
import { crossSiteRefused } from '@/lib/fetch-metadata'

// POST only: a GET must never sign anyone out, since any page can make one with a link or an image (TSK-83 L2). With
// no GET handler, Next.js answers 405. A form on another site can post, so that is refused too (ADM-14).
export async function POST(request: NextRequest) {
  if (crossSiteRefused(request.headers)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  await clearSession()
  return NextResponse.json({ success: true })
}

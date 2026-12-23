import { NextResponse } from 'next/server'
import { clearSession } from '@/lib/auth'

// POST only: a GET must never sign anyone out, since any page can make one with a link or an image (TSK-83 L2). With
// no GET handler, Next.js answers 405.
export async function POST() {
  await clearSession()
  return NextResponse.json({ success: true })
}

import { type NextRequest, NextResponse } from "next/server"
import { verifyUnsubscribe } from "@/lib/unsubscribe-token"
import { addSuppression, recordMailchimpOptOut } from "@/lib/firestore-suppression"
import { UNSUBSCRIBE_LINK_REASON, writeOptOutToMailchimp } from "@/lib/mailchimp-opt-out"

export const runtime = "nodejs"

// Public unsubscribe endpoint for broadcasts. Verifies the signed token, records
// the suppression, and writes the opt-out back to Mailchimp so consent is
// single-sourced (lib/mailchimp-opt-out.ts; the hourly push retries one that did
// not land). Supports GET (footer link → confirmation page) and POST
// (List-Unsubscribe-Post one-click from Gmail/Apple Mail).
//
// Never name anything in this module `process`: a binding of that name hides
// Node's `process`, and `process.env` then throws (the 2026-06-02 to 2026-12-15
// bug; lib/__tests__/mailchimp-opt-out.test.ts checks every route).

async function unsubscribe(email: string, token: string): Promise<boolean> {
  if (!verifyUnsubscribe(email, token)) return false
  await addSuppression(email, UNSUBSCRIBE_LINK_REASON)
  const outcome = await writeOptOutToMailchimp(email)
  try {
    await recordMailchimpOptOut(email, outcome)
  } catch (err) {
    // The suppression stands; with no recorded outcome the hourly push writes the opt-out again.
    console.error("[unsubscribe] Mailchimp outcome not recorded:", err instanceof Error ? err.name : "unknown")
  }
  return true
}

// Escape user-derived text before interpolating into the HTML response. The
// email comes off the query string; even though the success path is HMAC-token
// gated, we never reflect it raw.
function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  )
}

function confirmationPage(ok: boolean, email: string): NextResponse {
  const heading = ok ? "You&rsquo;re unsubscribed" : "Link not valid"
  const detail = ok
    ? `${escapeHtml(email)} will no longer receive 434 Media broadcasts.`
    : "This unsubscribe link is invalid or has expired."
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Unsubscribe</title></head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#041C32;background:#fff;">
  <div style="max-width:480px;margin:80px auto;padding:0 24px;text-align:center;">
    <h2 style="font-size:20px;margin:0 0 8px;">${heading}</h2>
    <p style="color:#6F7883;font-size:14px;line-height:1.6;margin:0;">${detail}</p>
  </div>
</body></html>`
  return new NextResponse(html, {
    status: ok ? 200 : 400,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  })
}

export async function GET(req: NextRequest) {
  const email = (req.nextUrl.searchParams.get("e") || "").toLowerCase().trim()
  const token = req.nextUrl.searchParams.get("t") || ""
  const ok = await unsubscribe(email, token)
  return confirmationPage(ok, email)
}

export async function POST(req: NextRequest) {
  // One-click (List-Unsubscribe-Post). Params come on the query string.
  const email = (req.nextUrl.searchParams.get("e") || "").toLowerCase().trim()
  const token = req.nextUrl.searchParams.get("t") || ""
  const ok = await unsubscribe(email, token)
  return NextResponse.json({ ok }, { status: ok ? 200 : 400 })
}

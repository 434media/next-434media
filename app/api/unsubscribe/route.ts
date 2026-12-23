import { type NextRequest, NextResponse } from "next/server"
import { verifyUnsubscribe } from "@/lib/unsubscribe-token"
import { addSuppression, recordMailchimpOptOut } from "@/lib/firestore-suppression"
import { UNSUBSCRIBE_LINK_REASON, writeOptOutToMailchimp } from "@/lib/mailchimp-opt-out"
import { ROLE, TYPE } from "@/lib/visual/tokens.generated"

export const runtime = "nodejs"

// Public unsubscribe endpoint for broadcasts and welcomes. Both methods verify
// the signed token in the link.
//
// GET (the footer link) changes nothing: mail scanners open every link they
// check. It shows a page that asks, with one button (TSK-83 L1; founder,
// 2026-12-14: "confirm page"). Only POST unsubscribes: that button, or a mail
// client's one-click request (List-Unsubscribe-Post, RFC 8058). It records the
// suppression, and writes the opt-out back to Mailchimp so consent is
// single-sourced (lib/mailchimp-opt-out.ts; the hourly push retries one that did
// not land). lib/__tests__/unsubscribe-confirm.test.ts pins both.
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

// The form's own field. It only picks the answer: the button's press gets a page,
// a mail client's request keeps its JSON. It never decides who is unsubscribed.
const FROM_PAGE = { name: "from", value: "page" }

// No action: the browser posts to the page's own address, so the link's token is
// never written into the page. No JavaScript.
const CONFIRM_FORM = `
    <form method="post" style="margin:24px 0 0;">
      <input type="hidden" name="${FROM_PAGE.name}" value="${FROM_PAGE.value}" />
      <button type="submit" style="-webkit-appearance:none;appearance:none;display:block;box-sizing:border-box;width:100%;margin:0;padding:14px 24px;border:0;border-radius:0;background:${ROLE.text};color:${ROLE.background};font-family:inherit;font-size:${TYPE.control.compactPx}px;line-height:${TYPE.control.lineHeight};font-weight:600;cursor:pointer;">Unsubscribe</button>
    </form>`

function page(status: number, heading: string, detail: string, form = ""): NextResponse {
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex, nofollow" /><title>Unsubscribe</title></head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${ROLE.text};background:${ROLE.background};">
  <div style="max-width:480px;margin:80px auto;padding:0 24px;text-align:center;">
    <h2 style="font-size:20px;margin:0 0 8px;">${heading}</h2>
    <p style="font-size:14px;line-height:1.6;margin:0;overflow-wrap:anywhere;">${detail}</p>${form}
  </div>
</body></html>`
  return new NextResponse(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
    },
  })
}

const confirmPage = (email: string) =>
  page(200, "Unsubscribe from 434 MEDIA emails?", `We will stop sending broadcasts to ${escapeHtml(email)}.`, CONFIRM_FORM)

const unsubscribedPage = (email: string) =>
  page(200, "You&rsquo;re unsubscribed", `${escapeHtml(email)} will no longer receive 434 MEDIA broadcasts.`)

// The same for every link that does not verify: it never names the address, or
// says whether one is on a list.
const invalidPage = () => page(400, "Link not valid", "This unsubscribe link is invalid or has expired.")

/** The link's address and token. They are on the query string for every method. */
function readLink(req: NextRequest): { email: string; token: string } {
  return {
    email: (req.nextUrl.searchParams.get("e") || "").toLowerCase().trim(),
    token: req.nextUrl.searchParams.get("t") || "",
  }
}

async function pressedOnPage(req: NextRequest): Promise<boolean> {
  try {
    return (await req.formData()).get(FROM_PAGE.name) === FROM_PAGE.value
  } catch {
    // No form body, or one that cannot be read: not our page's button.
    return false
  }
}

export async function GET(req: NextRequest) {
  const { email, token } = readLink(req)
  return verifyUnsubscribe(email, token) ? confirmPage(email) : invalidPage()
}

export async function POST(req: NextRequest) {
  const { email, token } = readLink(req)
  const ok = await unsubscribe(email, token)
  if (await pressedOnPage(req)) return ok ? unsubscribedPage(email) : invalidPage()
  return NextResponse.json({ ok }, { status: ok ? 200 : 400 })
}

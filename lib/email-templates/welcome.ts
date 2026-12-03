/**
 * The sign-up welcome email (SP-7): one short, plain message to someone who has just signed up for a brand's email
 * list on one of its sites. Pure: no Firestore, no network, no path aliases, so the test runs it directly.
 *
 * Deliberately text-first. It carries no logo, colour or other brand asset, so nothing in it has to be resolved to a
 * brand's visual standard (Display and Design Standard §1.1, "No asset by inheritance"); the brand appears as its
 * name only. Every message carries the sender's postal address and a working unsubscribe link, and the send adds the
 * one-click List-Unsubscribe headers (lib/welcome-email.ts).
 */

/** The brands whose sign-up forms send a welcome. The key is a code identifier, never display text. */
export const WELCOME_BRANDS = ["434media", "sdoh", "txmx", "thefeed", "ampd", "salutetotroops", "txmxfan"] as const
export type WelcomeBrand = (typeof WELCOME_BRANDS)[number]

export function isWelcomeBrand(value: unknown): value is WelcomeBrand {
  return typeof value === "string" && (WELCOME_BRANDS as readonly string[]).includes(value)
}

interface BrandCopy {
  /** Display name, verbatim as the master spells it. */
  name: string
  /** The site the person signed up on. */
  site: string
  /** The message, when it is not the list sign-up's. */
  subject?: string
  lines?: string[]
}

const BRAND_COPY: Record<WelcomeBrand, BrandCopy> = {
  "434media": { name: "434 MEDIA", site: "https://www.434media.com" },
  sdoh: { name: "¿Qué es SDOH?", site: "https://www.434media.com/sdoh" },
  txmx: { name: "TXMX Boxing", site: "https://www.txmxboxing.com" },
  thefeed: { name: "The Feed", site: "https://www.434media.com/thefeed" },
  ampd: { name: "AMPD Project", site: "https://www.ampdproject.com" },
  salutetotroops: { name: "Salute to Troops", site: "https://www.salutetotroops.com" },
  // A TXMX Boxing fan account (Fight Nights), not a list sign-up, so the message says so and promises no updates.
  txmxfan: {
    name: "TXMX Boxing",
    site: "https://www.txmxboxing.com/fight-nights",
    subject: "Your TXMX Boxing fan account is ready",
    lines: [
      "Your TXMX Boxing fan account is ready. Sign in at txmxboxing.com/fight-nights to make your picks.",
      "If you didn't create this account, reply to this email and we'll remove it.",
    ],
  },
}

/** 434 MEDIA's postal address, as the public site publishes it (components/PublicShell.tsx). */
export const POSTAL_ADDRESS = "434 MEDIA, 816 Camaron St., Suite 1.11, San Antonio, TX 78212"

export function brandName(brand: WelcomeBrand): string {
  return BRAND_COPY[brand].name
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export interface WelcomeEmail {
  subject: string
  html: string
  text: string
}

/**
 * The welcome for one brand. `unsubscribeUrl` is the signed link from lib/unsubscribe-token.ts. `signupSite` names the
 * page the form is on when it is not the brand's own site (the TXMX shop on 434media.com).
 */
export function buildWelcomeEmail(brand: WelcomeBrand, unsubscribeUrl: string, signupSite?: string): WelcomeEmail {
  const copy = BRAND_COPY[brand]
  const { name } = copy
  const site = signupSite ?? copy.site
  const subject = copy.subject ?? `You're signed up for ${name} updates`
  const lines = copy.lines ?? [
    `Thanks for signing up. You'll get ${name} updates at this address.`,
    `Reply to this email if you want to reach us.`,
  ]
  const footer =
    name === "434 MEDIA"
      ? `You're receiving this because you signed up at ${site}.`
      : `You're receiving this because you signed up at ${site}. ${name} is part of 434 MEDIA.`

  const text = [
    ...lines,
    "",
    "—",
    footer,
    POSTAL_ADDRESS,
    `Unsubscribe: ${unsubscribeUrl}`,
  ].join("\n")

  const u = escapeHtml(unsubscribeUrl)
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#ffffff;color:#111111;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" style="width:100%;border-collapse:collapse;">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" style="max-width:560px;width:100%;border-collapse:collapse;">
        <tr><td style="padding:0 0 16px 0;font-size:16px;font-weight:700;">${escapeHtml(name)}</td></tr>
        ${lines.map((l) => `<tr><td style="padding:0 0 12px 0;font-size:15px;line-height:1.6;">${escapeHtml(l)}</td></tr>`).join("\n        ")}
        <tr><td style="padding:24px 0 0 0;border-top:1px solid #e5e5e5;font-size:12px;line-height:1.6;color:#666666;">
          ${escapeHtml(footer)}<br />
          ${escapeHtml(POSTAL_ADDRESS)}<br />
          <a href="${u}" style="color:#666666;text-decoration:underline;">Unsubscribe</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`

  return { subject, html, text }
}

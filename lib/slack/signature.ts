/**
 * Slack request signing (https://api.slack.com/authentication/verifying-requests-from-slack), ported from
 * cos-crm-pilot `lib/slack/signature.ts` (Polí slice 4): `v0=` + HMAC-SHA256(signing secret, `v0:<timestamp>:<raw body>`).
 * The signature is checked first, then the timestamp (within five minutes). The raw body must be the exact bytes Slack
 * sent. Fails closed on anything malformed.
 */
import { createHmac, timingSafeEqual } from "node:crypto"

export const SLACK_MAX_SKEW_SECONDS = 300

export type SignatureCheck = "ok" | "bad-signature" | "stale"

export function checkSlackSignature(rawBody: string, timestamp: string | null, signature: string | null, signingSecret: string, nowSeconds: number): SignatureCheck {
  if (!signingSecret || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp) || !/^v0=[0-9a-f]{64}$/.test(signature)) return "bad-signature"
  const expected = Buffer.from(`v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`, "utf8").digest("hex")}`)
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "bad-signature"
  if (Math.abs(nowSeconds - Number(timestamp)) > SLACK_MAX_SKEW_SECONDS) return "stale"
  return "ok"
}

/** A signature for a body, as Slack makes it (tests and the preview's synthetic events). */
export function signSlackBody(rawBody: string, timestamp: string, signingSecret: string): string {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`, "utf8").digest("hex")}`
}

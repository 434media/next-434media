import { DAILY_SHARE_CAP, DEFAULT_SHARE_DAYS, MAX_SHARE_DAYS, REPEAT_WINDOW_MS, chicagoDay, countryCode, expiryFrom, hashShareToken, newShareToken, normalEmail, repeatKey, shareEmail, shareRefusal, shareUrl } from "./brand-share"
import type { BrandShare, BrandShareStore, ShareVia } from "./firestore-brand-shares"
import type { MessageInput } from "./core-model/messages"
import { brandShareMessage, shareLinkPlaceholder } from "./core-model/message-paths"
import { isSendsStopped } from "./outbound-gates"

/**
 * The one send path for a brand-book share (plan v11.2.1 Step 4 items 4 and 5): the brand page's "Share with vendor"
 * button and the "send the [brand] brand book to [name/email]" command both reach it through
 * POST /api/admin/brands/[id]/shares. In order, and nothing is stored or sent until every check passes:
 *   1. the brand has a brand book to share (its published version, which the share pins);
 *   2. outbound compliance: the recipient's jurisdiction (EXCLUDED_COUNTRIES) and the suppression list;
 *   3. the requester's daily cap (DAILY_SHARE_CAP, button and command together);
 *   4. not a repeat of the same share sent minutes ago (a double click, a retried command).
 * Checks 3 and 4 are taken atomically with the share's record (BrandShareStore.reserve).
 * Then the share is recorded (token hash only), mailed through Resend, and the record gets the message id. A refused
 * send says why; a failed mail marks the share failed, and a failed share never opens. Stop all, read immediately before
 * the mail goes (lib/brand-share-deps.ts), refuses with 409 and gives back the share's place, like a failed mail.
 */
export interface ShareRequest {
  brandId: string
  recipientName: string
  recipientEmail: string
  /** The recipient's country, as a code or an English name. */
  country: string
  expiresDays?: number
  via: ShareVia
  sender: { email: string; name: string }
}
export interface ShareBook { label: string; versionId: string; n: number }
export interface ShareDeps {
  shares: BrandShareStore
  /** The brand's shareable book: its published version when that version has a valid book, or why not. */
  book(brandId: string): Promise<{ ok: true; book: ShareBook } | { ok: false; reason: string }>
  isSuppressed(email: string): Promise<boolean>
  sendMail(m: { to: string; replyTo: string; subject: string; text: string; html: string }): Promise<{ id: string }>
  /** The sender address the mail goes out from (lib/brand-share-deps.ts SHARE_FROM). */
  from: string
  /** Keeps the message in the CRM (lib/core-model/messages-server.ts recordMessage). Never throws. */
  recordMessage(m: MessageInput): Promise<unknown>
  origin: string
  now?: () => Date
  newToken?: () => string
}
export type ShareOutcome =
  | { ok: true; share: BrandShare }
  | { ok: false; status: 400 | 404 | 409 | 429 | 500 | 502; code: "invalid" | "no_book" | "refused" | "cap" | "repeat" | "failed" | "sends_stopped"; error: string }

export async function sendBrandShare(req: ShareRequest, deps: ShareDeps): Promise<ShareOutcome> {
  const now = (deps.now ?? (() => new Date()))()
  const email = normalEmail(req.recipientEmail), name = req.recipientName.trim()
  const days = req.expiresDays ?? DEFAULT_SHARE_DAYS
  if (name.length > 100) return { ok: false, status: 400, code: "invalid", error: "The name is too long." }
  if (!Number.isInteger(days) || days < 1 || days > MAX_SHARE_DAYS) return { ok: false, status: 400, code: "invalid", error: `The link lasts 1 to ${MAX_SHARE_DAYS} days.` }

  const b = await deps.book(req.brandId)
  if (!b.ok) return { ok: false, status: 409, code: "no_book", error: `No brand book to share: ${b.reason}.` }

  const refusal = shareRefusal({ email, country: req.country }, await deps.isSuppressed(email))
  if (refusal) return refusal.invalid ? { ok: false, status: 400, code: "invalid", error: refusal.reason } : { ok: false, status: 409, code: "refused", error: refusal.reason }

  // The cap and the repeat guard are checked and taken in one transaction with the share's record, so two clicks (or
  // a click and a command) at the same moment cannot both pass: the second sees the first's counter and key.
  const sender = normalEmail(req.sender.email)
  const token = (deps.newToken ?? newShareToken)()
  const expiresAt = expiryFrom(now, days)
  const guard = { day: chicagoDay(now), key: repeatKey(sender, req.brandId, email, b.book.versionId), cap: DAILY_SHARE_CAP, windowMs: REPEAT_WINDOW_MS }
  let share: BrandShare
  try {
    const r = await deps.shares.reserve({
      brand_id: req.brandId, brand_label: b.book.label, version_id: b.book.versionId, version_n: b.book.n,
      recipient_name: name, recipient_email: email, recipient_country: countryCode(req.country)!,
      sender_email: sender, sender_name: req.sender.name || sender, via: req.via,
      token_hash: hashShareToken(token), created_at: now.toISOString(), expires_at: expiresAt,
    }, guard)
    if (!r.ok && r.reason === "cap") return { ok: false, status: 429, code: "cap", error: `You have sent ${r.used} brand books today, the daily limit (${DAILY_SHARE_CAP}). Nothing was sent; try again tomorrow.` }
    if (!r.ok) return { ok: false, status: 409, code: "repeat", error: `You sent this brand book to ${email} a few minutes ago. Nothing was sent again.` }
    share = r.share
  } catch (e) {
    console.error("[brand-share] could not record the share", e)
    return { ok: false, status: 500, code: "failed", error: "The share could not be recorded. Nothing was sent." }
  }

  const mail = shareEmail({ brand: b.book.label, recipientName: name, senderName: req.sender.name || sender, senderEmail: sender, url: shareUrl(deps.origin, token), expiresAt, versionId: b.book.versionId })
  try {
    const { id } = await deps.sendMail({ to: email, replyTo: sender, ...mail })
    await deps.shares.markSent(share.id, id)
    // The CRM keeps the full text (V1 item 4), but not the link's token: the stored copy names the share instead.
    const stored = shareEmail({ brand: b.book.label, recipientName: name, senderName: req.sender.name || sender, senderEmail: sender, url: shareLinkPlaceholder(share.id), expiresAt, versionId: b.book.versionId })
    await deps.recordMessage(brandShareMessage({ from: deps.from, to: email, replyTo: sender, ...stored, messageId: id, at: now.toISOString(), sentBy: sender }))
    return { ok: true, share: { ...share, status: "sent", resend_message_id: id } }
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    console.error("[brand-share] the mail was not sent", share.id, why)
    // A send that didn't happen gives back its place under the cap and its repeat key, so the requester can retry.
    await deps.shares.markFailed(share.id, why, guard).catch(() => {})
    if (isSendsStopped(e)) return { ok: false, status: 409, code: "sends_stopped", error: why }
    return { ok: false, status: 502, code: "failed", error: "The email service did not accept the message. Nothing was sent; try again." }
  }
}

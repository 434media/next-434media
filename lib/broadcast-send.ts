import { getResend, assertVerifiedSender } from "./resend"
import { inviteEmailHtml } from "./email-templates/lead-with-ops"
import { unsubscribeUrl } from "./unsubscribe-token"
import type { BroadcastRecipient } from "./broadcast-recipients"
import { broadcastMessage } from "./core-model/message-paths"
import type { MessageInput } from "./core-model/messages"
import { BROADCAST_PLACEHOLDERS } from "./core-model/messages"
import { isEmailShape } from "./email-shape"
import { assertSendsRunning, isSendsStopped, readStoredAgentControls } from "./outbound-gates"
import type { AgentControls } from "./agent/controls"

// Phase 3 send engine. Renders the branded invite per-recipient (FNAME + signed
// unsubscribe URL), sends via Resend batch API in throttled chunks, and logs the
// run to the `broadcasts` collection.
//
// Resilience: malformed addresses are dropped up front, and if a batch is
// rejected (Resend fails the WHOLE batch when any one address is bad), it falls
// back to per-email sends so one bad address can't take down 99 good ones.
//
// The ledger (outbound-compliance §4, "record immediately after, per recipient"; review 2026-12-09, M6): every batch
// Resend accepts, and every single send, is recorded through `record` before the next one goes, so a throw or a crash
// mid-run never loses who was already sent and a re-run cannot mail them again. Every call carries a Resend
// idempotency key (`<label>-b<i>` for a batch, `<label>-<email>` for a single). A single's key is the same on a re-run,
// so an address whose send was accepted but not yet recorded when a run died is not mailed twice inside Resend's
// 24-hour window. A re-run's batch whose key was used for other addresses is refused by Resend and falls back to
// singles.

const BATCH_SIZE = 100
const DELAY_MS = 1100 // between batches — keeps us under Resend's rate limit
const PER_EMAIL_DELAY_MS = 550 // during per-email fallback

function baseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || "https://www.434media.com"
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Conservative email validation — catches the cases Resend rejects (trailing/
 *  leading/double dots, missing parts) so they don't poison a batch. */
function isValidEmail(raw: string): boolean {
  const email = (raw || "").trim()
  // Linear check, not the backtracking /^[^\s@]+@[^\s@]+\.[^\s@]+$/ (CodeQL js/polynomial-redos).
  if (!isEmailShape(email)) return false
  const [local, domain] = email.split("@")
  if (!local || !domain) return false
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return false
  return true
}

export interface BroadcastSendResult {
  attempted: number
  sent: number
  failed: number
  /** Dropped before sending — malformed addresses. */
  invalid: number
  batches: number
  errors: Array<{ email: string; error: string }>
  /** Emails that actually sent. Each was recorded through `record` as it was accepted. */
  sentEmails: string[]
  broadcastId?: string
  /** True when Stop all was on, or was pressed mid-run: the rest were not sent and can go on a re-run. */
  stoppedAll?: boolean
}

export interface SendBroadcastOpts {
  recipients: BroadcastRecipient[]
  subject: string
  from: string
  replyTo: string
  registrationUrl: string
  dryRun?: boolean
  label?: string
  /**
   * The kill switch, read before every batch and every single send (V1 item 4). The default reads the stored production
   * switch, since the operator runs this from scripts/send-broadcast.ts on a laptop. An unreadable switch is stopped.
   */
  controls?: () => Promise<AgentControls>
  /**
   * Records sent addresses to the dedupe ledger, called after each accepted batch and each single send (M6). Required
   * for a real send: scripts/send-broadcast.ts passes recordSent bound to its campaign. A failed record stops the run.
   */
  record?: (emails: string[], broadcastId: string) => Promise<void>
  /** Hands mail to the provider. Defaults to Resend; a refusal throws. Injectable for tests. */
  sender?: BroadcastSender
  /** Writes the run's summary (the `broadcasts` collection by default). */
  log?: (broadcastId: string, summary: Record<string, unknown>) => Promise<void>
  /** Keeps the message in the CRM once (the shared recordMessage by default). Never throws. */
  recordCrm?: (m: MessageInput) => Promise<{ recorded: boolean; error?: string }>
  /** Waits between sends to stay under Resend's rate limit. Injectable so tests do not wait. */
  pause?: (ms: number) => Promise<void>
  /** The run's id; defaults to `<label>-<start time>`, fixed at the start so every ledger record carries the same one. */
  broadcastId?: string
}

export type BroadcastPayload = ReturnType<typeof buildPayload>

/** The provider. Each call throws when the provider refuses the mail; a return means it was accepted. */
export interface BroadcastSender {
  batch(chunk: BroadcastPayload[], idempotencyKey: string): Promise<void>
  single(payload: BroadcastPayload, idempotencyKey: string): Promise<void>
}

/** A Resend idempotency key, under its 256-character limit. */
export function broadcastKey(label: string, part: string): string {
  return `${label}-${part}`.slice(0, 256)
}

function buildPayload(r: BroadcastRecipient, opts: SendBroadcastOpts, base: string) {
  const unsub = unsubscribeUrl(base, r.email)
  return {
    from: opts.from,
    to: r.email,
    replyTo: opts.replyTo,
    subject: opts.subject,
    html: inviteEmailHtml({
      firstName: r.firstName,
      registrationUrl: opts.registrationUrl,
      unsubscribeUrl: unsub,
    }),
    headers: {
      "List-Unsubscribe": `<${unsub}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  }
}

export async function sendBroadcast(opts: SendBroadcastOpts): Promise<BroadcastSendResult> {
  assertVerifiedSender(opts.from)
  const base = baseUrl()

  const valid = opts.recipients.filter((r) => r.email && isValidEmail(r.email))
  const invalid = opts.recipients.length - valid.length
  const payloads = valid.map((r) => buildPayload(r, opts, base))
  const totalBatches = Math.ceil(payloads.length / BATCH_SIZE)

  if (opts.dryRun) {
    return {
      attempted: payloads.length,
      sent: 0,
      failed: 0,
      invalid,
      batches: totalBatches,
      errors: [],
      sentEmails: [],
    }
  }

  const record = opts.record
  if (!record) throw new Error("sendBroadcast: a real send needs `record`, so each batch reaches the ledger as it is sent")
  const sender = opts.sender ?? resendSender
  const label = opts.label || "broadcast"
  const broadcastId = opts.broadcastId ?? `${label}-${Date.now()}`
  const running = () => assertSendsRunning(opts.controls ?? readStoredAgentControls)
  const wait = opts.pause ?? sleep
  let stoppedAll = false
  let sent = 0
  let failed = 0
  let batches = 0
  const errors: Array<{ email: string; error: string }> = []
  const sentEmails: string[] = []

  for (let i = 0; i < payloads.length; i += BATCH_SIZE) {
    const chunk = payloads.slice(i, i + BATCH_SIZE)
    batches++
    let batchOk = false
    try {
      await running()
    } catch (err) {
      if (!isSendsStopped(err)) throw err
      stoppedAll = true
      break
    }
    try {
      await sender.batch(chunk, broadcastKey(label, `b${i / BATCH_SIZE}`))
      batchOk = true
    } catch {
      /* fall through to per-email */
    }
    if (batchOk) {
      const emails = chunk.map((c) => String(c.to))
      // Recorded before anything else is sent: a throw from here on cannot lose this batch.
      await record(emails, broadcastId)
      sent += chunk.length
      sentEmails.push(...emails)
    }

    if (!batchOk) {
      // A single bad address fails the whole batch — retry individually to
      // isolate the bad one(s) and still deliver the rest.
      for (const c of chunk) {
        try {
          await running()
        } catch (err) {
          if (!isSendsStopped(err)) throw err
          stoppedAll = true
          break
        }
        const email = String(c.to)
        let ok = false
        try {
          await sender.single(c, broadcastKey(label, email))
          ok = true
        } catch (e) {
          failed++
          errors.push({ email, error: e instanceof Error ? e.message : String(e) })
        }
        if (ok) {
          await record([email], broadcastId)
          sent++
          sentEmails.push(email)
        }
        await wait(PER_EMAIL_DELAY_MS)
      }
    }

    if (stoppedAll) break
    if (i + BATCH_SIZE < payloads.length) await wait(DELAY_MS)
  }

  await (opts.log ?? firestoreLog)(broadcastId, {
    id: broadcastId,
    label: opts.label || null,
    subject: opts.subject,
    from: opts.from,
    attempted: payloads.length,
    sent,
    failed,
    invalid,
    batches,
    errorsCount: errors.length,
    stoppedAll,
    sentAt: new Date().toISOString(),
  })

  // The CRM keeps the full text (V1 item 4), and a broadcast is stored once (founder guardrail 1): one record with the
  // body rendered once, placeholders where each person's copy differed (their first name, their own signed
  // unsubscribe link), and the list of everyone it actually went to. Never one copy per person.
  if (sentEmails.length > 0) {
    const recordMessage = opts.recordCrm ?? (await import("./core-model/messages-server")).recordMessage
    const crm = await recordMessage(
      broadcastMessage({
        from: opts.from,
        replyTo: opts.replyTo,
        subject: opts.subject,
        html: inviteEmailHtml({
          firstName: BROADCAST_PLACEHOLDERS.firstName,
          registrationUrl: opts.registrationUrl,
          unsubscribeUrl: BROADCAST_PLACEHOLDERS.unsubscribeUrl,
        }),
        sentEmails,
        broadcastId,
        label: opts.label,
        at: new Date().toISOString(),
      }),
    )
    if (!crm.recorded) console.error(`[broadcast] ${broadcastId} sent but NOT RECORDED in the CRM: ${crm.error}`)
  }

  if (stoppedAll) console.warn(`[broadcast] ${broadcastId} stopped: Stop all is on; ${payloads.length - sent - failed} not sent`)
  return { attempted: payloads.length, sent, failed, invalid, batches, errors, sentEmails, broadcastId, ...(stoppedAll ? { stoppedAll } : {}) }
}

/** Resend, with the result inspected: a refusal throws, so the loop above never records an unsent address. */
const resendSender: BroadcastSender = {
  async batch(chunk, idempotencyKey) {
    const { error } = await getResend().batch.send(chunk, { idempotencyKey })
    if (error) throw new Error(error.message || String(error))
  },
  async single(payload, idempotencyKey) {
    const { error } = await getResend().emails.send(payload, { idempotencyKey })
    if (error) throw new Error(error.message || String(error))
  },
}

async function firestoreLog(broadcastId: string, summary: Record<string, unknown>): Promise<void> {
  const { getDb } = await import("./firebase-admin")
  await getDb().collection("broadcasts").doc(broadcastId).set(summary)
}

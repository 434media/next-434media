import { createHash } from "node:crypto"
import { getResend, assertVerifiedSender } from "./resend"
import { SendRefused, sendError } from "./send-refusal"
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
// refused (Resend fails the WHOLE batch when any one address is bad), it falls
// back to per-email sends so one bad address can't take down 99 good ones.
// Only a clear refusal does that (lib/send-refusal.ts). With no clear answer the
// batch may have gone out, so it is asked once more under the same key; if there
// is still none, its addresses go to the ledger as `<run>:unclear`, so no re-run
// mails them again, and the run stops and names them.
//
// The ledger (outbound-compliance §4, "record immediately after, per recipient"; review 2026-12-09, M6): every batch
// Resend accepts, and every single send, is recorded through `record` before the next one goes, so a throw or a crash
// mid-run never loses who was already sent and a re-run cannot mail them again. Every call carries a Resend
// idempotency key (`<label>-b-<hash of its addresses>` for a batch, `<label>-<email>` for a single). Both are the same on
// a re-run with the same people, so a send that was accepted but not yet recorded when a run died is not repeated inside
// Resend's 24-hour window. A batch of other people never meets an old batch's key.

const BATCH_SIZE = 100
const DELAY_MS = 1100 // between batches — keeps us under Resend's rate limit
const PER_EMAIL_DELAY_MS = 550 // during per-email fallback
const UNCLEAR_RETRY_MS = 2000 // before asking again, under the same key, after no clear answer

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
  /**
   * Emails that may have gone out: the provider never gave a clear answer. In the ledger under `<broadcastId>:unclear`,
   * so a re-run leaves them out until someone checks Resend's log. The run stopped there; the rest can go on a re-run.
   */
  unclear: string[]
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

/**
 * The provider. A return means the mail was accepted, a SendRefused that it was not (lib/send-refusal.ts). Any other
 * error leaves it unknown.
 */
export interface BroadcastSender {
  batch(chunk: BroadcastPayload[], idempotencyKey: string): Promise<void>
  single(payload: BroadcastPayload, idempotencyKey: string): Promise<void>
}

/** A Resend idempotency key, under its 256-character limit. */
export function broadcastKey(label: string, part: string): string {
  return `${label}-${part}`.slice(0, 256)
}

/** A batch's key: the same people, whatever their order, get the same one. */
export function batchKey(label: string, emails: string[]): string {
  const people = emails.map((e) => e.toLowerCase().trim()).sort().join("\n")
  return broadcastKey(label, `b-${createHash("sha256").update(people).digest("hex").slice(0, 32)}`)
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
      unclear: [],
    }
  }

  const record = opts.record
  if (!record) throw new Error("sendBroadcast: a real send needs `record`, so each batch reaches the ledger as it is sent")
  if (!opts.sender) getResend() // A missing key throws here, before anything is handed over.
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
  const unclear: string[] = []

  /** One hand-off: null when accepted, the refusal's words when refused, "unclear" after two tries with no clear answer. */
  const handOff = async (send: () => Promise<void>): Promise<null | { refused: string } | "unclear"> => {
    for (let asked = false; ; asked = true) {
      try {
        if (asked) await running() // Stop all also stops the second try.
        await send()
        return null
      } catch (err) {
        // A refusal of the second try says nothing about the first.
        if (asked) return "unclear"
        if (err instanceof SendRefused) return { refused: err.message }
        await wait(UNCLEAR_RETRY_MS)
      }
    }
  }
  const setAside = async (emails: string[]) => {
    await record(emails, `${broadcastId}:unclear`)
    unclear.push(...emails)
  }

  for (let i = 0; i < payloads.length; i += BATCH_SIZE) {
    const chunk = payloads.slice(i, i + BATCH_SIZE)
    batches++
    try {
      await running()
    } catch (err) {
      if (!isSendsStopped(err)) throw err
      stoppedAll = true
      break
    }
    const emails = chunk.map((c) => String(c.to))
    const batch = await handOff(async () => { await sender.batch(chunk, batchKey(label, emails)) })
    if (batch === "unclear") {
      await setAside(emails)
      break
    }
    if (!batch) {
      // Recorded before anything else is sent: a throw from here on cannot lose this batch.
      await record(emails, broadcastId)
      sent += chunk.length
      sentEmails.push(...emails)
    } else {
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
        const single = await handOff(async () => { await sender.single(c, broadcastKey(label, email)) })
        if (single === "unclear") {
          await setAside([email])
          break
        }
        if (single) {
          failed++
          errors.push({ email, error: single.refused })
        } else {
          await record([email], broadcastId)
          sent++
          sentEmails.push(email)
        }
        await wait(PER_EMAIL_DELAY_MS)
      }
    }

    if (stoppedAll || unclear.length > 0) break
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
    unclear: unclear.length,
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

  if (unclear.length > 0) console.error(`[broadcast] ${broadcastId} stopped: ${unclear.length} may or may not have gone out; check Resend's log`)
  if (stoppedAll) console.warn(`[broadcast] ${broadcastId} stopped: Stop all is on; ${payloads.length - sent - failed} not sent`)
  return { attempted: payloads.length, sent, failed, invalid, batches, errors, sentEmails, unclear, broadcastId, ...(stoppedAll ? { stoppedAll } : {}) }
}

/** Resend, with the result inspected: an error throws, so the loop above never records an unsent address. */
const resendSender: BroadcastSender = {
  async batch(chunk, idempotencyKey) {
    const { error } = await getResend().batch.send(chunk, { idempotencyKey })
    if (error) throw sendError(error)
  },
  async single(payload, idempotencyKey) {
    const { error } = await getResend().emails.send(payload, { idempotencyKey })
    if (error) throw sendError(error)
  },
}

async function firestoreLog(broadcastId: string, summary: Record<string, unknown>): Promise<void> {
  const { getDb } = await import("./firebase-admin")
  await getDb().collection("broadcasts").doc(broadcastId).set(summary)
}

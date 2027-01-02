import { type NextRequest, NextResponse } from "next/server"
import { requireSendCapable } from "@/lib/auth"
import { requireStepUpIfFounder } from "@/lib/founder-step-up-server"
import { generateGatewayText, GATEWAY_TEXT_MODELS } from "@/lib/ai-gateway-text"
import { buildLeadOutreachPrompt, buildTemplateFillPrompt } from "@/lib/lead-prompt"
import { getSequenceTemplates } from "@/lib/outreach-templates"
import { getLeadById, appendLeadActivity, updateLeadSequenceTx } from "@/lib/firestore-leads"
import { decideControl, decideEnrol, unansweredStep, type ControlDecision, type EnrolDecision } from "@/lib/outreach-claim"
import { advanceSequence, runSequenceStep } from "@/lib/outreach-sequence"
import { assertSendsRunning, isSendsStopped, lookupWall } from "@/lib/outbound-gates"
import { unfilledPlaceholders } from "@/lib/outreach-footer"
import { coldOutreachGateForLead } from "@/lib/prospecting/scorer"
import { centralDay } from "@/lib/task-rule"
import type { Lead, OutreachSequence, OutreachSequenceStep } from "@/types/crm-types"

export const runtime = "nodejs"
export const maxDuration = 60

// Default subjects — the rep edits these in the confirm step.
function defaultSubject(n: 1 | 2 | 3, lead: Lead): string {
  const co = lead.company || "434 Media"
  if (n === 1) return `434 Media × ${lead.company || "your team"}`
  if (n === 2) return `Following up — ${co}`
  return `One last note`
}

// Split an AI "Subject: …\n\n<body>" reply (template-fill path) into parts.
// Falls back to the default subject if the model didn't emit a subject line.
function parseFilledEmail(text: string, fallbackSubject: string): { subject: string; body: string } {
  const t = (text || "").trim()
  const m = t.match(/^\s*\**\s*subject\s*:?\s*\**\s*(.+?)\s*$/im)
  if (m) {
    const subject = m[1].replace(/\*+$/, "").trim()
    const body = t.replace(m[0], "").trim()
    return { subject: subject || fallbackSubject, body: body || t }
  }
  return { subject: fallbackSubject, body: t }
}

// POST /api/admin/leads/[id]/sequence
// Body: { action: "draft" | "enroll" | "pause" | "resume" | "stop", steps?: [...], alreadySent?: boolean }
//
//  draft  — generate the 3 step drafts for the rep to review (no persist)
//  enroll — store the rep-confirmed 3 steps, activate, and send step 1 now
//  pause/resume/stop — manage an active sequence; a resume with a step in doubt needs `alreadySent`, whether that step
//  went out
//
// Enroll and resume send email, so the founder's own session confirms with Touch ID first; no one else is asked. Draft,
// pause and stop send nothing and never wait.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireSendCapable()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params

  let body: { action?: string; steps?: Array<{ n: number; subject?: string; body?: string }>; alreadySent?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const action = body.action

  if (action === "enroll" || action === "resume") {
    const step = await requireStepUpIfFounder("send", "POST /api/admin/leads/[id]/sequence", auth.session)
    if ("error" in step) return NextResponse.json({ error: step.error, stepUp: step.stepUp }, { status: step.status })
  }

  const lead = await getLeadById(id)
  if (!lead) return NextResponse.json({ error: "Lead not found" }, { status: 404 })

  // ── draft: generate the 3 step bodies for review (no persist) ──
  if (action === "draft") {
    const repName = auth.session.name || undefined
    // Hybrid: if the GTM squad has designated an approved template for a step
    // (a `find` SOP tagged sequence-1/2/3), the AI personalizes THAT per-lead;
    // otherwise it writes the step from scratch. Never blocks on template fetch.
    const templates = await getSequenceTemplates()
    try {
      const steps = await Promise.all(
        ([1, 2, 3] as const).map(async (n) => {
          const tpl = templates[n]
          if (tpl) {
            const { prompt, system } = buildTemplateFillPrompt({
              lead,
              repName,
              step: n,
              subjectTemplate: tpl.subject,
              bodyTemplate: tpl.body,
            })
            const text = await generateGatewayText({
              model: GATEWAY_TEXT_MODELS.outreachDraft,
              task: { task: `lead:${id}`, kind: "outreach-draft", property: "434" },
              // Subject + body, and thinking shares the budget on Claude 5.
              maxTokens: 2000,
              effort: "low",
              system,
              prompt,
            })
            const { subject, body } = parseFilledEmail(text || "", defaultSubject(n, lead))
            return { n, subject, body }
          }
          const { prompt, system } = buildLeadOutreachPrompt({ lead, repName, step: n })
          const text = await generateGatewayText({
            model: GATEWAY_TEXT_MODELS.outreachDraft,
            task: { task: `lead:${id}`, kind: "outreach-draft", property: "434" },
            maxTokens: 2000,
            effort: "low",
            // Constants only, the same for every lead and step (the step guidance is in `prompt`).
            cacheSystem: true,
            system,
            prompt,
          })
          return { n, subject: defaultSubject(n, lead), body: (text || "").trim() }
        }),
      )
      return NextResponse.json({
        success: true,
        steps,
        // Which steps used an approved template vs. from-scratch — for a UI hint.
        templated: { 1: !!templates[1], 2: !!templates[2], 3: !!templates[3] },
      })
    } catch (err) {
      console.error(`[sequence draft ${id}]`, err)
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Failed to draft sequence" },
        { status: 502 },
      )
    }
  }

  // ── enroll: persist confirmed steps, activate, send step 1 ──
  if (action === "enroll") {
    // Stop all (V1 item 4): enrolment sends step 1 now, so it is refused while the stop is on rather than queueing a
    // send for later. The step itself reads the switch again immediately before it goes out.
    try {
      await assertSendsRunning()
    } catch (err) {
      if (!isSendsStopped(err)) throw err
      return NextResponse.json({ error: err.message, code: err.code }, { status: 409 })
    }
    if (lead.status === "converted" || lead.status === "archived") {
      return NextResponse.json({ error: `Cannot enroll a ${lead.status} lead` }, { status: 400 })
    }
    if (!lead.email) {
      return NextResponse.json({ error: "Lead has no email address" }, { status: 400 })
    }
    // Cold outbound is US-only (master 5.3): a cold lead that can't be read as
    // the United States is not enrolled. Warm and inbound leads pass ungated.
    const jurisdiction = coldOutreachGateForLead(lead)
    if (!jurisdiction.allowed) {
      console.warn(`[sequence enroll ${id}] blocked cold enrolment: ${jurisdiction.reason}`)
      return NextResponse.json(
        { error: `Not enrolled. ${jurisdiction.reason}`, code: "jurisdiction" },
        { status: 403 },
      )
    }
    // The Lookup wall (TSK-117): a person in the Lookup is not enrolled. No override; an unreadable answer refuses.
    const lookup = await lookupWall(lead.email)
    if (lookup.kind !== "send") {
      if (lookup.kind === "hold") console.error(`[sequence enroll ${id}] ${lookup.why}`)
      return NextResponse.json(
        {
          error: lookup.kind === "refuse" ? `Not enrolled: ${lookup.why}.` : `Not enrolled: the Removed list could not be checked (${lookup.why}). Try again shortly.`,
          code: lookup.code,
        },
        { status: 409 },
      )
    }
    const input = Array.isArray(body.steps) ? body.steps : []
    if (input.length !== 3) {
      return NextResponse.json({ error: "Exactly 3 steps are required" }, { status: 400 })
    }
    const steps: OutreachSequenceStep[] = []
    for (const n of [1, 2, 3] as const) {
      const s = input.find((x) => x.n === n)
      const subject = (s?.subject || "").trim()
      const text = (s?.body || "").trim()
      if (!subject || !text) {
        return NextResponse.json({ error: `Step ${n} needs a subject and body` }, { status: 400 })
      }
      const unfilled = unfilledPlaceholders(subject, text)
      if (unfilled.length) {
        return NextResponse.json({ error: `Not enrolled: fill in ${unfilled.join(", ")} in step ${n} first.`, code: "unfilled_placeholder" }, { status: 400 })
      }
      steps.push({ n, subject, body: text })
    }

    const sequence: OutreachSequence = {
      status: "active",
      steps,
      next_step: 1,
      next_send_at: centralDay(new Date()),
      enrolled_at: new Date().toISOString(),
      enrolled_by: auth.session.email,
    }

    try {
      // In one transaction with the read (review 2026-12-09, M5): enrolling over an active or paused sequence would
      // write a new enrolled_at, a new idempotency key, and send step 1 again. Refused instead.
      const enrol = await updateLeadSequenceTx<EnrolDecision>(id, (cur) => {
        const d = decideEnrol(cur)
        return d.ok ? { next: sequence, result: d } : { result: d }
      })
      if (!enrol.ok) return NextResponse.json({ error: enrol.reason, code: "already_enrolled" }, { status: 409 })
      const enrolled = await getLeadById(id)
      if (!enrolled) return NextResponse.json({ error: "Lead not found" }, { status: 404 })
      await appendLeadActivity(id, {
        type: "note",
        actor: auth.session.email,
        detail: "Enrolled in 3-email outreach sequence",
      }).catch(() => {})
      // Send step 1 immediately; the cron handles steps 2 and 3.
      const result = await runSequenceStep(enrolled)
      const updated = await getLeadById(id)
      return NextResponse.json({ success: true, lead: updated, firstStep: result })
    } catch (err) {
      console.error(`[sequence enroll ${id}]`, err)
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Failed to enroll sequence" },
        { status: 500 },
      )
    }
  }

  // ── pause / resume / stop ──
  // Written through the sequence transaction (review 2026-12-09, M5), decided on the sequence as read inside it, so a
  // stale read never overwrites a claim or a step a run has just settled, and a stop never erases a fresh claim.
  if (action === "pause" || action === "resume" || action === "stop") {
    const seq = lead.outreach_sequence
    if (!seq) return NextResponse.json({ error: "Lead has no sequence" }, { status: 400 })
    if (action === "resume") {
      // Same gate as enrolment, so a sequence started before it can't resume
      // to a cold lead outside the United States.
      const jurisdiction = coldOutreachGateForLead(lead)
      if (!jurisdiction.allowed) {
        console.warn(`[sequence resume ${id}] blocked cold resume: ${jurisdiction.reason}`)
        return NextResponse.json(
          { error: `Not resumed. ${jurisdiction.reason}`, code: "jurisdiction" },
          { status: 403 },
        )
      }
    }
    const now = new Date()
    const doubt = action === "resume" ? unansweredStep(seq, now) : null
    const answer =
      typeof body.alreadySent === "boolean"
        ? { alreadySent: body.alreadySent, advance: (s: OutreachSequence, step: number, at: Date) => advanceSequence(s, step as 1 | 2 | 3, at) }
        : undefined
    const control = await updateLeadSequenceTx<ControlDecision<OutreachSequence>>(id, (cur) => {
      const d = decideControl(cur, action, now, answer)
      return d.ok ? { next: d.next, result: d } : { result: d }
    })
    if (!control.ok) return NextResponse.json({ error: control.reason, code: "sequence_state" }, { status: 409 })
    const updated = await getLeadById(id)
    await appendLeadActivity(id, {
      type: "note",
      actor: auth.session.email,
      detail: `Outreach sequence ${action === "stop" ? "stopped" : action + "d"}${doubt ? `: email ${doubt.step} ${answer?.alreadySent ? "had gone out" : "had not gone out and is sent again"}` : ""}`,
    }).catch(() => {})
    return NextResponse.json({ success: true, lead: updated })
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 })
}

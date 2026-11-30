/**
 * The Ask panel's Send card (V1 item 4, the Ask panel slice; founder, 2026-11-30: "approve A, B and C"). The run only
 * shows a draft already waiting in To do (lib/ask/run.ts send_waiting_draft); the owner's click on the card sends it.
 * His click is the instruction, and his instruction is the approval (register IMP-27 as amended):
 *  - the founder only, and only from one of his own Ask turns;
 *  - only a draft still waiting, and only exactly what the card showed: the hash he saw must match the draft now;
 *  - then the same decision and send as To do's Approve and send (lib/agent/review-server.ts): Stop all is read before
 *    the claim and again before the provider, suppression refuses, the provider call is idempotent, and the email is
 *    stored in full on the CRM. The path's send flag and the test-sink allow-list gate only unattended sends.
 * What Ask may send is decision A: only drafts already waiting in To do, never an email it composes.
 */
import { askOn, type AgentControls } from "../agent/controls"
import type { AgentDb } from "../agent/ledger-server"
import type { SendResult } from "../agent/send-email"
import { AskRefused } from "./edits"
import type { AskPerson } from "./run"

export interface SendCardInput {
  taskId: string
  approvalId: string
  hash: string
}

export function parseSendCard(body: Record<string, unknown> | null): SendCardInput | null {
  if (!body) return null
  const { taskId, approvalId, hash } = body
  if (typeof taskId !== "string" || !/^ask-[A-Za-z0-9-]{1,80}$/.test(taskId)) return null
  if (typeof approvalId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(approvalId)) return null
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return null
  return { taskId, approvalId, hash }
}

export interface SendCardDeps {
  db: AgentDb
  controls: () => Promise<AgentControls>
  /** The draft as it is now, or null. */
  approval: (id: string) => Promise<{ status: string; hash: string } | null>
  /** The founder's approval of exactly the hash shown (decideApproval). */
  approve: (id: string, shownHash: string) => Promise<void>
  /** The send, owner-instructed (sendApproval with `instructed: true`). */
  send: (id: string) => Promise<SendResult>
}

/** The click on a Send card. Throws AskRefused (with a status) when nothing may go; otherwise the send's result. */
export async function sendFromCard(i: SendCardInput, person: AskPerson, deps: SendCardDeps): Promise<SendResult> {
  if (!person.founder || !person.actor) throw new AskRefused("Only the owner sends from Ask.", 403)
  if (!askOn(await deps.controls())) throw new AskRefused("Ask is switched off, or the agents are stopped. Nothing was sent.", 409)
  await deps.db.run(async (tx) => {
    const t = await tx.getTask(i.taskId)
    if (!t || t.objective !== "ask" || t.requestedBy !== person.actor) throw new AskRefused("This card is not from one of your Ask turns.", 404)
  })
  const a = await deps.approval(i.approvalId)
  if (!a) throw new AskRefused("That draft was not found.", 404)
  if (a.status !== "pending") throw new AskRefused("That draft is no longer waiting. Nothing was sent.", 409)
  if (a.hash !== i.hash) throw new AskRefused("The draft changed after this card was shown. Ask again to see it as it is now. Nothing was sent.", 409)
  await deps.approve(i.approvalId, i.hash)
  return deps.send(i.approvalId)
}

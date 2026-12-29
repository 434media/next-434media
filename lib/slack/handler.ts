/**
 * Polí in Slack, on the 434 connector (Polí slice 4a; founder, 2026-12-05, "approved, 12-21"). Rules-only (decision D1):
 * fixed commands read by code, no model call, $0 a turn.
 *
 * Request path (inside Slack's 3 s): the signature, then the timestamp, then the workspace, then the event's shape and
 * relevance (an @mention, a DM, or a plain reply in a thread where the same person @mentioned Polí earlier, read from the
 * thread itself with conversations.replies). Answers 200; the work runs after the response (`after()` in the route).
 *
 * Work path, exactly once:
 *  1. Claim: a transactional create of the ledger task `slack-<event_id>`. A second delivery of the same event finds it
 *     and stops there. No cron, no lease, no new collection: the turn is one or two transactions and one post.
 *  2. Identity, before any work: the Slack user id in `CONNECTOR_434_SLACK_MEMBERS`, their address in
 *     `CONNECTOR_434_CALLERS`, then the roster gate (lib/connector-434/dispatch.ts slackPersonOf). A non-member gets one
 *     "no access" line.
 *  3. The command, if the member holds it, under Stop all and Chief of Staff off (reads included). Writes go through the
 *     connector's own work functions with `via: "slack-command"` (decision D2), so the hourly limit and the ledger apply.
 *     Task lists are sent only in a DM; in a channel Polí answers with the outcome only (Security Policy §7.1).
 *  4. The reply, then the claim's ledger task is closed: done, or failed with the reason code.
 * A top-level catch replies "That didn't go through — try again" and marks the event failed.
 *
 * Logged by command and outcome code only, with client `slack`; never the message text.
 */
import { advance, buildEntry, newTask, type AgentTask } from "../agent/ledger"
import type { AgentDb } from "../agent/ledger-server"
import { logCall, type SlackPerson } from "../connector-434/dispatch"
import { SLACK_VIA, WORK_SKILL, WorkRefused, workAllowed } from "../connector-434/work"
import { addTaskNote, closeConnectorTask, createConnectorTask, listMyOpenTasks, type WorkCaller, type WorkDeps } from "../connector-434/work-server"
import type { SlackApi } from "./api"
import { HELP, NEW_NEEDS_DATE, parseCommand, type SlackCommand } from "./commands"
import { memberOf, type SlackMember } from "./members"
import { checkSlackSignature } from "./signature"

export const NO_ACCESS = "You don't have access to Polí in Slack. Ask Marcos to add you."
export const FAILED = "That didn't go through — try again."
export const DM_ONLY = "I send task lists only in a direct message. DM me `tasks`."
export const SLACK_OBJECTIVE = "slack-command"
/** At most this many tasks in one Slack reply. */
export const SLACK_LIST_LIMIT = 25

export interface SlackEventFields { type: string; user: string; text: string; channel: string; ts: string; thread_ts?: string; channel_type?: string }

export interface SlackDeps {
  signingSecret: string
  teamId: string
  nowMs(): number
  api: SlackApi
  members: SlackMember[]
  person(email: string): Promise<SlackPerson>
  /** The kill switch now (lib/agent/controls.ts readAgentControls). */
  controls(): Promise<{ stopped: boolean; skills: Record<string, string> }>
  workDeps(): Promise<WorkDeps>
  /** The ledger's store, for the claim and its close. */
  db: AgentDb
  /** Preview only: the reply is returned, not posted (the route decides; app/api/slack/events/route.ts). */
  capture?: boolean
}

interface RawEvent { type?: string; subtype?: string; user?: string; bot_id?: string; text?: string; channel?: string; channel_type?: string; ts?: string; thread_ts?: string }
interface Envelope { type?: string; challenge?: string; team_id?: string; event_id?: string; event?: RawEvent; authorizations?: { user_id?: string; is_bot?: boolean }[] }

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })

/** What the work path did: the reply (null when nothing was posted) and the outcome code. */
export interface SlackOutcome { reply: string | null; code: string }

export function handleSlackRequest(rawBody: string, headers: Headers, deps: SlackDeps): { response: Response; work?: () => Promise<SlackOutcome> } {
  const sig = checkSlackSignature(rawBody, headers.get("x-slack-request-timestamp"), headers.get("x-slack-signature"), deps.signingSecret, Math.floor(deps.nowMs() / 1000))
  if (sig !== "ok") return { response: json(401, { error: sig === "stale" ? "stale_request" : "invalid_signature" }) }
  let env: Envelope
  try { env = JSON.parse(rawBody) } catch { return { response: json(400, { error: "invalid_body" }) } }
  if (env.type === "url_verification" && typeof env.challenge === "string") return { response: json(200, { challenge: env.challenge }) }
  if (env.team_id !== deps.teamId) return { response: json(200, { ok: true, ignored: "other_workspace" }) }
  if (env.type !== "event_callback" || typeof env.event_id !== "string" || !/^[A-Za-z0-9]{4,64}$/.test(env.event_id) || !env.event) return { response: json(200, { ok: true, ignored: "not_a_handled_event" }) }
  const e = env.event, botUserId = env.authorizations?.find((a) => a.is_bot)?.user_id
  const mention = botUserId ? `<@${botUserId}>` : null
  const human = !!e.user && !e.bot_id && !e.subtype && e.user !== botUserId && typeof e.text === "string" && !!e.channel && !!e.ts
  // @mentions arrive as app_mention; the duplicate "message" copy of a mention is dropped here. A plain thread reply
  // that @mentions someone else is addressed to that person, not Polí.
  const candidate = human && (e.type === "app_mention" || (e.type === "message" && (isDm(e) || (!!e.thread_ts && !(mention && e.text!.includes(mention)) && !mentionsSomeoneElse(e.text!, botUserId)))))
  if (!candidate) return { response: json(200, { ok: true, ignored: "not_for_poli" }) }
  const event: SlackEventFields = { type: e.type!, user: e.user!, text: e.text!, channel: e.channel!, ts: e.ts!, ...(e.thread_ts ? { thread_ts: e.thread_ts } : {}), ...(e.channel_type ? { channel_type: e.channel_type } : {}) }
  const eventId = env.event_id
  return { response: json(200, { ok: true }), work: () => receive(eventId, event, botUserId, deps) }
}

export function mentionsSomeoneElse(text: string, botUserId: string | undefined): boolean {
  return [...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/g)].some((m) => m[1] !== botUserId)
}

/** A direct message: Slack's `im` channel type, or a D… conversation id (app_mention events carry no channel type). */
export const isDm = (e: { channel_type?: string; channel?: string }) => e.channel_type === "im" || /^D[A-Z0-9]+$/.test(e.channel ?? "")

/** Addressed = an @mention or a DM; a plain thread reply counts only from someone who @mentioned Polí in that thread. */
async function addressed(e: SlackEventFields, botUserId: string | undefined, deps: SlackDeps): Promise<boolean> {
  if (e.type === "app_mention" || isDm(e)) return true
  if (!botUserId || !e.thread_ts) return false
  const history = await deps.api.threadHistory(e.channel, e.thread_ts).catch(() => [])
  return history.some((m) => m.ts !== e.ts && m.user === e.user && typeof m.text === "string" && m.text.includes(`<@${botUserId}>`))
}

const taskIdOf = (eventId: string) => `slack-${eventId}`

/** The claim: create `slack-<event_id>` if absent, in one transaction. False when it already exists (a repeat delivery). */
export async function claimEvent(db: AgentDb, eventId: string, at: string): Promise<boolean> {
  return db.run(async (tx) => {
    const id = taskIdOf(eventId)
    if (await tx.getTask(id)) return false
    let task: AgentTask = newTask({ id, property: "434", objective: SLACK_OBJECTIVE, workflow: `${WORK_SKILL}/slack`, budgetUsd: 0, lineage: { event: `slack:${eventId}` }, requestedBy: "system", now: at })
    const e1 = buildEntry(task, { kind: "task_created", actor: "system", refs: { event: `slack:${eventId}` } }, at)
    task = advance(task, e1)
    tx.appendEntry(e1)
    tx.putTask(task)
    return true
  })
}

/** Closes the claim: `run_started`, then `run_finished` with the outcome code; done, or failed. */
async function finishEvent(db: AgentDb, eventId: string, actor: string, code: string, ok: boolean, at: string): Promise<void> {
  await db.run(async (tx) => {
    let task = await tx.getTask(taskIdOf(eventId))
    if (!task || task.state !== "queued") return
    const e2 = buildEntry(task, { kind: "run_started", actor }, at)
    task = advance(task, e2, "running")
    const e3 = buildEntry(task, { kind: "run_finished", actor, reasonCode: code }, at)
    task = advance(task, e3, ok ? "done" : "failed")
    tx.appendEntry(e2)
    tx.appendEntry(e3)
    tx.putTask(task)
  })
}

async function receive(eventId: string, e: SlackEventFields, botUserId: string | undefined, deps: SlackDeps): Promise<SlackOutcome> {
  if (!(await addressed(e, botUserId, deps))) return { reply: null, code: "not-addressed" }
  const at = () => new Date(deps.nowMs()).toISOString()
  if (!(await claimEvent(deps.db, eventId, at()))) {
    logCall("slack", { role: "unknown", client: "slack" }, { refused: "duplicate-event" })
    return { reply: null, code: "duplicate-event" }
  }
  let actor = "system", outcome: SlackOutcome
  try {
    const r = await respond(e, eventId, deps)
    actor = r.actor ?? actor
    outcome = { reply: r.reply, code: r.code }
  } catch (error) {
    console.error("[slack] command failed:", error instanceof Error ? error.name : "error")
    outcome = { reply: FAILED, code: "failed" }
  }
  const threadTs = e.thread_ts ?? (isDm(e) ? undefined : e.ts)
  const ok = outcome.code !== "failed"
  try {
    if (!deps.capture && outcome.reply) await deps.api.post(e.channel, outcome.reply, threadTs)
  } finally {
    await finishEvent(deps.db, eventId, actor, outcome.code, ok, at()).catch((error) => console.error("[slack] ledger close failed:", error instanceof Error ? error.name : "error"))
  }
  return outcome
}

/** Said when not every open task was read (my_open_tasks' read_capped): the list may miss some (TSK-188). */
const LIST_CUT = "\nNot every open task could be read, so some of yours may be missing here. The Tasks page in the admin lists them all."

/** One line per task, for a DM. */
/** The person's open tasks as a Slack reply. `total` is all of them (my_open_tasks' total_open); `tasks` may be a page. */
export function taskLines(tasks: { ref: string | null; title: string; due_date: string | null }[], total = tasks.length, cut = false): string {
  if (!tasks.length) return cut ? `None of the tasks read are yours.${LIST_CUT}` : "You have no open tasks."
  const shown = tasks.slice(0, SLACK_LIST_LIMIT)
  const lines = shown.map((t) => `• ${t.ref ?? "(no ref)"} · ${t.title}${t.due_date ? ` · due ${t.due_date}` : ""}`)
  const rest = Math.max(total, tasks.length) - shown.length
  const more = rest > 0 ? `\n…and ${rest} more in To do.` : ""
  return `Your open tasks (${Math.max(total, tasks.length)}):\n${lines.join("\n")}${more}${cut ? LIST_CUT : ""}`
}

const CODE_OF: Record<SlackCommand["cmd"], string> = { tasks: "slack-tasks", new: "slack-new", note: "slack-note", done: "slack-done", help: "slack-help", unknown: "slack-unknown" }

async function respond(e: SlackEventFields, eventId: string, deps: SlackDeps): Promise<{ reply: string; code: string; actor?: string }> {
  const member = memberOf(deps.members, e.user)
  if (!member) {
    logCall("slack", { role: "none", client: "slack" }, { refused: "not-a-member" })
    return { reply: NO_ACCESS, code: "not-a-member" }
  }
  const person = await deps.person(member.email)
  if (!person.ok) {
    logCall("slack", { role: "none", client: "slack" }, { refused: person.reason })
    return { reply: NO_ACCESS, code: person.reason }
  }
  const who = { role: person.role, client: "slack" }
  const command = parseCommand(e.text)
  const tool = `slack:${command.cmd}`
  if (command.cmd === "help" || command.cmd === "unknown") {
    logCall(tool, who)
    return { reply: HELP, code: CODE_OF[command.cmd], actor: person.work.actor }
  }
  if (!member.commands.includes(command.cmd)) {
    logCall(tool, who, { refused: "not-granted" })
    return { reply: `In Slack you can use: ${member.commands.map((c) => `\`${c}\``).join(", ")} and \`help\`.`, code: "not-granted", actor: person.work.actor }
  }
  // Stop all and Chief of Staff off stop Slack too, reads included (Chief of Staff SOP §6).
  const off = workAllowed(await deps.controls())
  if (off) {
    logCall(tool, who, { refused: off.code })
    return { reply: off.message, code: off.code, actor: person.work.actor }
  }
  const w: WorkCaller = { ...person.work, via: SLACK_VIA }
  try {
    switch (command.cmd) {
      case "tasks": {
        if (!isDm(e)) {
          logCall(tool, who, { refused: "dm-only" })
          return { reply: DM_ONLY, code: "dm-only", actor: w.actor }
        }
        const r = await listMyOpenTasks(await deps.workDeps(), w)
        logCall(tool, who, { count: r.tasks.length, total_open: r.total_open })
        return { reply: taskLines(r.tasks, r.total_open, r.read_capped), code: CODE_OF.tasks, actor: w.actor }
      }
      case "new": {
        if (!command.due) {
          logCall(tool, who, { refused: "date-required" })
          return { reply: NEW_NEEDS_DATE, code: "date-required", actor: w.actor }
        }
        const r = await createConnectorTask(await deps.workDeps(), w, { title: command.title, due_date: command.due, skill_version: SLACK_VIA, source_key: `slack:${eventId}` })
        logCall(tool, who, { ref: r.ref })
        return { reply: `${r.ref} created, assigned to you.`, code: CODE_OF.new, actor: w.actor }
      }
      case "note": {
        const r = await addTaskNote(await deps.workDeps(), w, { ref: command.ref, note: command.text, kind: command.kind, skill_version: SLACK_VIA })
        logCall(tool, who, { ref: r.ref, kind: r.kind })
        return { reply: `Noted on ${r.ref}.`, code: CODE_OF.note, actor: w.actor }
      }
      case "done": {
        const r = await closeConnectorTask(await deps.workDeps(), w, { ref: command.ref, note: command.note, skill_version: SLACK_VIA })
        logCall(tool, who, { ref: r.ref, for_other: r.for_other })
        return { reply: `${r.ref} closed.`, code: CODE_OF.done, actor: w.actor }
      }
    }
  } catch (error) {
    if (error instanceof WorkRefused) {
      logCall(tool, who, { refused: error.code })
      return { reply: error.message, code: error.code, actor: w.actor }
    }
    throw error
  }
}

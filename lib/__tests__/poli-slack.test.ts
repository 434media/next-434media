/**
 * Offline. Polí in Slack on the 434 connector (Polí slice 4a; founder, 2026-12-05, "approved, 12-21"): request signing,
 * relevance, the member and caller gates, the switch, the command parser, DM-only lists, a repeated event, the item
 * key, add_task_note's permissions, the route's fence, and MCP's tool lists. No network, no Firestore.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { founderRowKeys } from "../founder-rows"
import { AGENT_TASKS_COLLECTION, verifyChain, type AgentTask } from "../agent/ledger"
import { POLI_READ_LIMIT, readOpenDocs } from "../agent/poli-server"
import { slackPersonOf, type SlackPerson } from "../connector-434/dispatch"
import { SLACK_VIA, WorkRefused, checkNote } from "../connector-434/work"
import { addTaskNote, closeConnectorTask, createConnectorTask, type WorkCaller, type WorkDeps } from "../connector-434/work-server"
import { CONTEXT_TOOL, WORK_TOOLS, connectorToolsFor } from "../connector-434/tools"
import type { SlackApi, SlackMessage } from "../slack/api"
import { HELP, commandText, parseCommand } from "../slack/commands"
import { readSlackControls, slackFence } from "../slack/fence"
import { DM_ONLY, FAILED, NO_ACCESS, handleSlackRequest, isDm, mentionsSomeoneElse, taskLines, type SlackDeps } from "../slack/handler"
import { parseSlackMembers, type SlackMember } from "../slack/members"
import { checkSlackSignature, signSlackBody } from "../slack/signature"
import { STAGING_PROJECT_ID } from "../preview-auth"
import { MemoryAgentDb } from "./helpers/agent-db"
import { tasksIn } from "./helpers/tasks-collection"

const SECRET = "test-signing-secret", TEAM = "T0TEST", BOT = "UPOLI1"
const NOW_MS = Date.parse("2026-12-05T18:00:00.000Z"), NOW_S = Math.floor(NOW_MS / 1000)
const FOUNDER_EMAIL = "founder@434media.com", STAFF_EMAIL = "staff@434media.com"
const ENV = { ADMIN_FOUNDER_EMAIL: FOUNDER_EMAIL }
const FOUNDER: WorkCaller = { actor: "founder", assignee: "Marcos", email: FOUNDER_EMAIL, via: SLACK_VIA }
const STAFF: WorkCaller = { actor: "member:staff01", assignee: "Staff Person", email: STAFF_EMAIL, via: SLACK_VIA }
const MEMBERS: SlackMember[] = [
  { userId: "UFOUNDER", email: FOUNDER_EMAIL, commands: ["tasks", "new", "note", "done"] },
  { userId: "USTAFF", email: STAFF_EMAIL, commands: ["tasks", "note"] },
]
const ON = { stopped: false, skills: { "chief-of-staff": "proof" } }

function workDeps(db: MemoryAgentDb, over: Partial<WorkDeps> = {}): WorkDeps {
  let n = 0
  return {
    recordMessage: async () => ({ recorded: true, id: "x", duplicate: false }),
    db,
    now: () => new Date(NOW_MS).toISOString(),
    newId: () => `task${++n}`,
    controls: async () => ON,
    // Slack never asks for the version; a call would mean the D2 exception leaked.
    publishedVersion: async () => { throw new Error("Slack must not read the published version") },
    // The founder's rows reach no one else (lib/founder-rows.ts): his keys, read for any other caller.
    founderRowKeys: async () => founderRowKeys([FOUNDER_EMAIL], ["Marcos"]),
    recentTasks: async (since) => [...db.col(AGENT_TASKS_COLLECTION).values()].map((t) => t as AgentTask).filter((t) => t.createdAt >= since),
    tasksWhere: async (field, value, limit) =>
      [...db.col("crm_tasks").entries()].map(([id, data]) => ({ id, data: data as Record<string, unknown> })).filter(({ data }) => field.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), data) === value)
        .slice(0, limit),
    openTasks: () => readOpenDocs(tasksIn(db.col("crm_tasks"))),
    ...over,
  }
}

function fakeApi(history: SlackMessage[] = []) {
  const posts: { channel: string; text: string; threadTs?: string }[] = []
  const api: SlackApi = { post: async (channel, text, threadTs) => (posts.push({ channel, text, threadTs }), true), threadHistory: async () => history }
  return { api, posts }
}

function slackDeps(db: MemoryAgentDb, over: Partial<SlackDeps> & { work?: Partial<WorkDeps> } = {}) {
  const { api, posts } = fakeApi()
  const persons: Record<string, SlackPerson> = {
    [FOUNDER_EMAIL]: { ok: true, work: FOUNDER, role: "crm_super_admin", owner: true },
    [STAFF_EMAIL]: { ok: true, work: STAFF, role: "crm_only", owner: false },
  }
  const { work, ...rest } = over
  const wd = workDeps(db, work)
  const d: SlackDeps = {
    signingSecret: SECRET, teamId: TEAM, nowMs: () => NOW_MS, api, members: MEMBERS,
    person: async (e) => persons[e] ?? { ok: false, reason: "not-a-caller" },
    controls: async () => ON, workDeps: async () => wd, db, ...rest,
  }
  return { d, posts }
}

let seq = 0
function envelope(event: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "event_callback", team_id: TEAM, event_id: `Ev${++seq}ABCD`, authorizations: [{ user_id: BOT, is_bot: true }], event: { ts: "1765000000.000100", ...event }, ...over })
}
function signed(body: string, ts = String(NOW_S), secret = SECRET) {
  return new Headers({ "x-slack-request-timestamp": ts, "x-slack-signature": signSlackBody(body, ts, secret) })
}
const dm = (user: string, text: string) => ({ type: "message", channel_type: "im", channel: "D0DM1", user, text })
const mention = (user: string, text: string) => ({ type: "app_mention", channel: "C0CHAN", user, text: `<@${BOT}> ${text}` })

async function run(body: string, d: SlackDeps) {
  const r = handleSlackRequest(body, signed(body), d)
  assert.equal(r.response.status, 200)
  return r.work ? r.work() : null
}

// ── Signing ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test("signature: good, bad and stale; the signature is checked before the timestamp; malformed fails closed", () => {
  const body = '{"a":1}', ts = String(NOW_S)
  assert.equal(checkSlackSignature(body, ts, signSlackBody(body, ts, SECRET), SECRET, NOW_S), "ok")
  assert.equal(checkSlackSignature(body + " ", ts, signSlackBody(body, ts, SECRET), SECRET, NOW_S), "bad-signature")
  assert.equal(checkSlackSignature(body, ts, signSlackBody(body, ts, "other"), SECRET, NOW_S), "bad-signature")
  const old = String(NOW_S - 301)
  assert.equal(checkSlackSignature(body, old, signSlackBody(body, old, SECRET), SECRET, NOW_S), "stale")
  // A stale timestamp with a wrong signature reads as a bad signature: the signature comes first.
  assert.equal(checkSlackSignature(body, old, signSlackBody(body, old, "other"), SECRET, NOW_S), "bad-signature")
  assert.equal(checkSlackSignature(body, ts, null, SECRET, NOW_S), "bad-signature")
  assert.equal(checkSlackSignature(body, ts, signSlackBody(body, ts, SECRET), "", NOW_S), "bad-signature")
  assert.equal(checkSlackSignature(body, "12a", "v0=" + "0".repeat(64), SECRET, NOW_S), "bad-signature")
})

test("request: 401 on a bad or stale signature, the URL challenge, another workspace ignored, no work", () => {
  const db = new MemoryAgentDb()
  const { d } = slackDeps(db)
  const body = envelope(dm("UFOUNDER", "tasks"))
  const bad = handleSlackRequest(body, signed(body, String(NOW_S), "nope"), d)
  assert.equal(bad.response.status, 401)
  assert.equal(bad.work, undefined)
  const old = String(NOW_S - 600)
  assert.equal(handleSlackRequest(body, signed(body, old), d).response.status, 401)
  const challenge = JSON.stringify({ type: "url_verification", challenge: "abc" })
  assert.equal(handleSlackRequest(challenge, signed(challenge), d).response.status, 200)
  const other = envelope(dm("UFOUNDER", "tasks"), { team_id: "T0OTHER" })
  const r = handleSlackRequest(other, signed(other), d)
  assert.equal(r.response.status, 200)
  assert.equal(r.work, undefined)
})

// ── Relevance ───────────────────────────────────────────────────────────────────────────────────────────────────────

test("relevance: mentions and DMs; bots, edits and the duplicate message copy of a mention are dropped; thread replies only after a mention", async () => {
  const db = new MemoryAgentDb()
  const { d } = slackDeps(db)
  const work = (e: Record<string, unknown>) => { const b = envelope(e); return handleSlackRequest(b, signed(b), d).work }
  assert.ok(work(mention("UFOUNDER", "help")))
  assert.ok(work(dm("UFOUNDER", "help")))
  assert.equal(work({ ...dm("UFOUNDER", "help"), bot_id: "B1" }), undefined)
  assert.equal(work({ ...dm("UFOUNDER", "help"), subtype: "message_changed" }), undefined)
  assert.equal(work({ ...dm(BOT, "help") }), undefined)
  // The "message" copy of an @mention in a thread is dropped (the app_mention carries it).
  assert.equal(work({ type: "message", channel: "C0CHAN", thread_ts: "1.0", user: "UFOUNDER", text: `<@${BOT}> help` }), undefined)
  // A thread reply addressed to someone else is theirs.
  assert.equal(work({ type: "message", channel: "C0CHAN", thread_ts: "1.0", user: "UFOUNDER", text: "<@UOTHER1> can you?" }), undefined)
  // A plain channel message, no thread: not for Polí.
  assert.equal(work({ type: "message", channel: "C0CHAN", user: "UFOUNDER", text: "help" }), undefined)
  assert.equal(mentionsSomeoneElse(`<@${BOT}> hi <@UOTHER1|x>`, BOT), true)
  assert.equal(mentionsSomeoneElse(`<@${BOT}> hi`, BOT), false)
  assert.equal(isDm({ channel: "D0ABC" }), true)
  assert.equal(isDm({ channel: "C0ABC", channel_type: "channel" }), false)

  // A plain thread reply counts only when the same person @mentioned Polí earlier in that thread.
  const reply = { type: "message", channel: "C0CHAN", thread_ts: "1.0", ts: "1.5", user: "UFOUNDER", text: "help" }
  const earlier = fakeApi([{ ts: "1.0", user: "UFOUNDER", text: `<@${BOT}> hi` }])
  const yes = await run(envelope(reply), { ...d, api: earlier.api })
  assert.equal(yes?.reply, HELP)
  assert.equal(earlier.posts[0].threadTs, "1.0")
  const someoneElse = fakeApi([{ ts: "1.0", user: "USTAFF", text: `<@${BOT}> hi` }])
  assert.deepEqual(await run(envelope(reply), { ...d, api: someoneElse.api }), { reply: null, code: "not-addressed" })
  assert.equal(someoneElse.posts.length, 0)
})

// ── Commands ────────────────────────────────────────────────────────────────────────────────────────────────────────

test("parser: the five commands, mentions stripped; anything else is unknown", () => {
  assert.equal(commandText(`<@${BOT}>   tasks  `), "tasks")
  // A label never spans another "<", so a flood of unclosed mentions is linear, not polynomial (CodeQL js/polynomial-redos).
  const flood = "<@U0|".repeat(50_000)
  const t0 = Date.now()
  commandText(flood)
  mentionsSomeoneElse(flood, BOT)
  assert.ok(Date.now() - t0 < 1000, "mention stripping stays linear")
  assert.equal(commandText(`<@USTAFF|Staff Person> tasks`), "tasks")
  assert.deepEqual(parseCommand("tasks"), { cmd: "tasks" })
  assert.deepEqual(parseCommand("My tasks?"), { cmd: "tasks" })
  assert.deepEqual(parseCommand("help"), { cmd: "help" })
  assert.deepEqual(parseCommand("new Call the venue due 2026-12-09"), { cmd: "new", title: "Call the venue", due: "2026-12-09" })
  assert.deepEqual(parseCommand("new Call the venue"), { cmd: "new", title: "Call the venue" })
  assert.deepEqual(parseCommand("note tsk-12 Sent the deck"), { cmd: "note", ref: "TSK-12", text: "Sent the deck", kind: "progress" })
  assert.deepEqual(parseCommand("note TSK-12 result: signed"), { cmd: "note", ref: "TSK-12", text: "signed", kind: "result" })
  assert.deepEqual(parseCommand("done TSK-7 Paid"), { cmd: "done", ref: "TSK-7", note: "Paid" })
  for (const t of ["done TSK-7", "note TSK-7", "draft a reply to Jane", "find Jane", "finance", "close TSK-7 x", ""]) assert.deepEqual(parseCommand(t), { cmd: "unknown" }, t)
})

test("members: the variable fails closed; a teammate holds only the commands their entry names", () => {
  const ok = JSON.stringify([{ userId: "UFOUNDER", email: "Founder@434media.com", commands: ["tasks", "new", "note", "done"] }, { userId: "USTAFF", email: STAFF_EMAIL, commands: ["tasks", "note"] }])
  assert.deepEqual(parseSlackMembers({ ...ENV, CONNECTOR_434_SLACK_MEMBERS: ok }).map((m) => [m.userId, m.email, m.commands.length]), [["UFOUNDER", FOUNDER_EMAIL, 4], ["USTAFF", STAFF_EMAIL, 2]])
  const bad = [
    undefined, "", "nope", "{}", "[]",
    JSON.stringify([{ userId: "USTAFF", email: STAFF_EMAIL, commands: ["tasks", "find"] }]),
    JSON.stringify([{ userId: "USTAFF", email: "staff@example.org", commands: ["tasks"] }]),
    JSON.stringify([{ userId: "bad", email: STAFF_EMAIL, commands: ["tasks"] }]),
    JSON.stringify([{ userId: "USTAFF", email: STAFF_EMAIL, commands: ["tasks"], role: "admin" }]),
    JSON.stringify([{ userId: "USTAFF", email: STAFF_EMAIL, commands: ["tasks"] }, { userId: "USTAFF", email: "x@434media.com", commands: ["tasks"] }]),
  ]
  for (const v of bad) assert.deepEqual(parseSlackMembers({ ...ENV, CONNECTOR_434_SLACK_MEMBERS: v }), [], String(v))
  // Teammates' own tasks (TSK-40) wait on this setting: an entry of `tasks` and `note` stays that, and `new` or `done` is there only when named.
  const staff = (commands: string[], env: Record<string, string> = ENV) => parseSlackMembers({ ...env, CONNECTOR_434_SLACK_MEMBERS: JSON.stringify([{ userId: "USTAFF", email: STAFF_EMAIL, commands }]) }).map((m) => m.commands)
  for (const commands of [["tasks", "note"], ["tasks", "note", "new"], ["tasks", "note", "new", "done"]]) assert.deepEqual(staff(commands), [commands])
  // Without the founder setting, nobody may hold new or done.
  for (const command of ["new", "done"]) assert.deepEqual(staff(["tasks", command], {}), [], command)
  assert.deepEqual(parseSlackMembers({ CONNECTOR_434_SLACK_MEMBERS: ok }), [])
})

test("identity: on CONNECTOR_434_CALLERS, then the roster gate, then a roster name; writes carry the Slack provenance", async () => {
  const callers = () => [FOUNDER_EMAIL, STAFF_EMAIL]
  const roster = async (e: string) => (e === STAFF_EMAIL ? { id: "staff01", record: { name: "Staff Person" } } : { id: "f1", record: { name: "Marcos" } })
  const authorize = async () => ({ authorized: true as const, role: "crm_only" })
  assert.deepEqual(await slackPersonOf("other@434media.com", { callerEmails: callers, authorize, roster, env: ENV }), { ok: false, reason: "not-a-caller" })
  assert.deepEqual(await slackPersonOf(STAFF_EMAIL, { callerEmails: callers, authorize: async () => ({ authorized: false, reason: "deactivated" }), roster, env: ENV }), { ok: false, reason: "roster" })
  assert.deepEqual(await slackPersonOf(STAFF_EMAIL, { callerEmails: callers, authorize, roster: async () => null, env: ENV }), { ok: false, reason: "no-roster-identity" })
  const staff = await slackPersonOf(" Staff@434media.com ", { callerEmails: callers, authorize, roster, env: ENV })
  assert.ok(staff.ok)
  assert.deepEqual(staff.ok && staff.work, { actor: "member:staff01", assignee: "Staff Person", email: STAFF_EMAIL, admin: false, via: SLACK_VIA })
  const founder = await slackPersonOf(FOUNDER_EMAIL, { callerEmails: callers, authorize, roster, env: ENV })
  assert.equal(founder.ok && founder.work.actor, "founder")
})

test("member and caller refusals: one no-access line, nothing written beyond the event's own ledger task", async () => {
  const db = new MemoryAgentDb()
  const { d, posts } = slackDeps(db)
  assert.deepEqual(await run(envelope(dm("UNOBODY", "tasks")), d), { reply: NO_ACCESS, code: "not-a-member" })
  // A member whose address is not (or no longer) a connector caller.
  const off = slackDeps(db, { person: async () => ({ ok: false, reason: "not-a-caller" }) })
  assert.deepEqual(await run(envelope(dm("UFOUNDER", "tasks")), off.d), { reply: NO_ACCESS, code: "not-a-caller" })
  assert.equal(db.col("crm_tasks").size, 0)
  assert.deepEqual(posts.map((p) => p.text), [NO_ACCESS])
  const t = [...db.col(AGENT_TASKS_COLLECTION).values()] as AgentTask[]
  assert.equal(t.length, 2)
  assert.ok(t.every((x) => x.state === "done" && x.objective === "slack-command"))
})

test("grants: staff whose entry holds tasks and note are refused new and done, with what they can use", async () => {
  const db = new MemoryAgentDb()
  const { d } = slackDeps(db)
  const r = await run(envelope(dm("USTAFF", "new Do a thing")), d)
  assert.equal(r?.code, "not-granted")
  assert.match(r!.reply!, /`tasks`, `note`/)
  assert.equal((await run(envelope(dm("USTAFF", "done TSK-1 ok")), d))?.code, "not-granted")
  assert.equal(db.col("crm_tasks").size, 0)
  // help and anything unknown need no grant, and answer with the one-line help.
  assert.deepEqual(await run(envelope(dm("USTAFF", "write me an email")), d), { reply: HELP, code: "slack-unknown" })
})

test("Stop all and Chief of Staff off stop Slack, reads included", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("a", { ref: "TSK-2", title: "Mine", assigned_to: "Marcos", status: "not_started" })
  for (const [controls, code] of [[{ stopped: true, skills: { "chief-of-staff": "proof" } }, "stopped"], [{ stopped: false, skills: {} }, "skill-off"], [{ stopped: false, skills: { "chief-of-staff": "off" } }, "skill-off"]] as [{ stopped: boolean; skills: Record<string, string> }, string][]) {
    const { d } = slackDeps(db, { controls: async () => controls })
    assert.equal((await run(envelope(dm("UFOUNDER", "tasks")), d))?.code, code)
    assert.equal((await run(envelope(dm("UFOUNDER", "new Something")), d))?.code, code)
  }
  assert.equal(db.col("crm_tasks").size, 1)
})

test("tasks: listed only in a DM; in a channel the outcome only", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("a", { ref: "TSK-2", title: "Mine, later", assigned_to: "Marcos", status: "not_started", due_date: "2026-12-09" })
  db.col("crm_tasks").set("b", { ref: "TSK-3", title: "Theirs", assigned_to: "Staff Person", status: "not_started" })
  const { d, posts } = slackDeps(db)
  const inDm = await run(envelope(dm("UFOUNDER", "tasks")), d)
  assert.equal(inDm?.code, "slack-tasks")
  assert.match(inDm!.reply!, /TSK-2 · Mine, later · due 2026-12-09/)
  assert.doesNotMatch(inDm!.reply!, /Theirs/)
  assert.equal(posts[0].threadTs, undefined)
  const inChannel = await run(envelope(mention("UFOUNDER", "tasks")), d)
  assert.deepEqual(inChannel, { reply: DM_ONLY, code: "dm-only" })
  assert.doesNotMatch(posts[1].text, /TSK-2/)
  assert.equal(posts[1].threadTs, "1765000000.000100")
  assert.equal(taskLines([]), "You have no open tasks.")
  // The connector returns a page; Slack counts from the whole list, so "more" is never short (founder, 2026-12-14).
  const page = Array.from({ length: 50 }, (_, i) => ({ ref: `TSK-${i + 1}`, title: `Row ${i + 1}`, due_date: null }))
  const listed = taskLines(page, 130)
  assert.match(listed, /^Your open tasks \(130\):/)
  assert.match(listed, /…and 105 more in To do\.$/)
})

test("tasks: when not every open task could be read, the DM says so, with a list and without one (TSK-188)", async () => {
  const db = new MemoryAgentDb()
  for (let i = 0; i <= POLI_READ_LIMIT; i++) db.col("crm_tasks").set(`k${String(i).padStart(5, "0")}`, { ref: `TSK-${7001 + i}`, title: `Open ${i}`, assigned_to: i < 2 ? "Marcos" : "Someone Else", status: "not_started" })
  const { d } = slackDeps(db)
  const his = (await run(envelope(dm("UFOUNDER", "tasks")), d))!.reply!
  assert.match(his, /^Your open tasks \(2\):/)
  assert.match(his, /Not every open task could be read, so some of yours may be missing here\. The Tasks page in the admin lists them all\.$/)
  const theirs = (await run(envelope(dm("USTAFF", "tasks")), d))!.reply!
  assert.match(theirs, /Not every open task could be read/)
  assert.doesNotMatch(theirs, /You have no open tasks/)
})

test("new: one task with the event as its item key and the Slack provenance; done closes it", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_meta").set("ref_counter_TSK", { next: 40 })
  const { d } = slackDeps(db)
  const body = envelope(dm("UFOUNDER", "new Call the venue due 2026-12-09"))
  const created = await run(body, d)
  assert.deepEqual(created, { reply: "TSK-40 created, assigned to you.", code: "slack-new" })
  const task = db.get<Record<string, unknown>>("crm_tasks", "task1")!
  assert.equal(task.title, "Call the venue")
  assert.equal(task.due_date, "2026-12-09")
  const connector = task.connector as Record<string, unknown>
  assert.equal(connector.via, SLACK_VIA)
  assert.equal(connector.skill_version, undefined)
  assert.match(String(connector.source_key), /^[a-f0-9]{64}$/)
  // The same item key (the event id) again is refused as a duplicate by the connector itself.
  const eventId = JSON.parse(body).event_id
  await assert.rejects(createConnectorTask(workDeps(db, { newId: () => "task99" }), FOUNDER, { title: "Call the venue", due_date: "2026-12-09", skill_version: SLACK_VIA, source_key: `slack:${eventId}` }), (e: unknown) => e instanceof WorkRefused && e.code === "duplicate")

  const done = await run(envelope(dm("UFOUNDER", "done TSK-40 Booked for Friday")), d)
  assert.deepEqual(done, { reply: "TSK-40 closed.", code: "slack-done" })
  assert.equal(db.get<Record<string, unknown>>("crm_tasks", "task1")!.status, "completed")
})

// ── A teammate's own tasks (TSK-40) ─────────────────────────────────────────────────────────────────────────────────

/** Two teammates whose entries name all four commands. The second's role closes anyone's task in the admin. */
const OWN_TASKS = {
  staff: { user: "USTAFF", work: STAFF },
  "a teammate with an admin role": { user: "UADMIN", work: { actor: "member:admin01", assignee: "Admin Person", email: "admin@434media.com", admin: true, via: SLACK_VIA } as WorkCaller },
}
function ownTaskDeps(db: MemoryAgentDb, over: Parameters<typeof slackDeps>[1] = {}) {
  const people = Object.values(OWN_TASKS)
  return slackDeps(db, {
    members: people.map((p) => ({ userId: p.user, email: p.work.email, commands: ["tasks", "new", "note", "done"] })),
    person: async (e) => {
      const p = people.find((x) => x.work.email === e)
      return p ? { ok: true, work: p.work, role: p.work.admin ? "full_admin" : "crm_only", owner: false } : { ok: false, reason: "not-a-caller" }
    },
    ...over,
  })
}
const row = (ref: string, assigned_to: string | undefined, over: Record<string, unknown> = {}) => ({ ref, title: `Row ${ref}`, status: "not_started", due_date: "2026-12-09", ...(assigned_to ? { assigned_to } : {}), ...over })

test("a teammate's new: the task is theirs, whatever its words say and whatever their role (TSK-40)", async () => {
  for (const [who, { user, work }] of Object.entries(OWN_TASKS)) {
    const db = new MemoryAgentDb()
    db.col("crm_meta").set("ref_counter_TSK", { next: 40 })
    const { d } = ownTaskDeps(db)
    assert.deepEqual(await run(envelope(dm(user, "new Ask Marcos to call the venue, assigned to Marcos due 2026-12-09")), d), { reply: "TSK-40 created, assigned to you.", code: "slack-new" }, who)
    const task = db.get<Record<string, unknown>>("crm_tasks", "task1")!
    assert.deepEqual([task.assigned_to, task.assigned_by, task.created_by], [work.assignee, work.assignee, work.assignee], who)
    assert.deepEqual((task.connector as Record<string, unknown>).by, work.actor, who)
    // Listed for them and closed by them: the whole round, with the ledger naming them.
    assert.match((await run(envelope(dm(user, "tasks")), d))!.reply!, /TSK-40 · Ask Marcos/, who)
    assert.deepEqual(await run(envelope(dm(user, "done TSK-40 Booked")), d), { reply: "TSK-40 closed.", code: "slack-done" }, who)
    const closed = db.get<Record<string, unknown>>("crm_tasks", "task1")!
    assert.equal(closed.status, "completed", who)
    assert.deepEqual([(closed.closed as Record<string, unknown>).by, (closed.closed as Record<string, unknown>).for_other], [work.actor, false], who)
    const ledger = ([...db.col(AGENT_TASKS_COLLECTION).values()] as AgentTask[]).filter((t) => t.objective !== "slack-command")
    assert.deepEqual(ledger.map((t) => t.requestedBy), [work.actor, work.actor], who)
  }
})

test("a teammate's done and note: a row that is not theirs reads exactly as one that does not exist, and is untouched (TSK-40)", async () => {
  for (const [who, { user, work }] of Object.entries(OWN_TASKS)) {
    const db = new MemoryAgentDb()
    const rows: Record<string, Record<string, unknown>> = {
      another: row("TSK-10", "Ana Teammate"),
      "another, closed": row("TSK-11", "Ana Teammate", { status: "completed" }),
      unassigned: row("TSK-12", undefined),
      "the founder's": row("TSK-13", "Marcos"),
      "Polí's": row("TSK-15", undefined, { source: "poli" }),
      "the security check's, in their name": row("TSK-16", work.assignee, { source: "security-check" }),
      "one of two that share a reference": row("TSK-17", "Ana Teammate"),
      "the other of the two": row("TSK-17", "Marcos"),
    }
    for (const [id, data] of Object.entries(rows)) db.col("crm_tasks").set(id, structuredClone(data))
    const { d, posts } = ownTaskDeps(db)
    for (const command of ["done", "note"]) {
      const none = await run(envelope(dm(user, `${command} TSK-999 Finished it`)), d)
      assert.deepEqual(none, { reply: "You have no task with that reference.", code: "not-found" }, `${command}, ${who}`)
      for (const [id, data] of Object.entries(rows)) assert.deepEqual(await run(envelope(dm(user, `${command} ${data.ref} Finished it`)), d), none, `${command}, ${id}, ${who}`)
    }
    for (const [id, data] of Object.entries(rows)) assert.deepEqual(db.get("crm_tasks", id), data, `${id}, ${who}`)
    // Nor are they listed, or named in anything posted.
    assert.equal((await run(envelope(dm(user, "tasks")), d))?.reply, "You have no open tasks.", who)
    assert.ok(posts.every((p) => !/Row TSK|TSK-\d|Ana|Marcos|Polí/.test(p.text)), who)
    // Nothing but the events' own records is in the ledger.
    assert.ok(([...db.col(AGENT_TASKS_COLLECTION).values()] as AgentTask[]).every((t) => t.objective === "slack-command"), who)
  }
})

test("a teammate's done: a row they made that is now on the founder's list is not closed from Slack, and their note on it still is kept (TSK-40)", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("asked", row("TSK-14", "Marcos", { created_by: "Staff Person", assigned_by: "Staff Person" }))
  const { d } = ownTaskDeps(db)
  assert.equal((await run(envelope(dm("USTAFF", "done TSK-14 Finished it")), d))?.code, "not-found")
  assert.equal(db.get<Record<string, unknown>>("crm_tasks", "asked")!.status, "not_started")
  assert.equal((await run(envelope(dm("USTAFF", "note TSK-14 Sent the file")), d))?.code, "slack-note")
})

test("a teammate's done: no row on the founder's list is closed from Slack, however it names them (founder, 2026-12-29; TSK-40)", async () => {
  for (const [who, { user, work }] of Object.entries(OWN_TASKS)) {
    const db = new MemoryAgentDb()
    const theirs = { created_by: work.assignee, assigned_by: work.assignee }
    const next = { next_owner: { kind: "person", name: work.assignee, set_by: "founder", set_at: "2026-12-14T18:00:00.000Z" } }
    const rows: Record<string, Record<string, unknown>> = {
      "theirs before, now his": row("TSK-50", "Marcos", { ...theirs, updated_by: work.assignee }),
      "his, by his address": row("TSK-51", FOUNDER_EMAIL, theirs),
      "his, they act next": row("TSK-52", "Marcos", next),
      "his, theirs before and they act next": row("TSK-53", "Marcos", { ...theirs, ...next }),
      "Polí's, assigned to them, they act next": row("TSK-54", work.assignee, { source: "poli", ...theirs, ...next }),
      "the skill scout's, assigned to them, they act next": row("TSK-55", work.assignee, { source: "skill-scout", ...next }),
      "the security check's, assigned to them, they act next": row("TSK-56", work.assignee, { source: "security-check", ...next }),
    }
    for (const data of Object.values(rows)) db.col("crm_tasks").set(String(data.ref), structuredClone(data))
    const { d } = ownTaskDeps(db)
    for (const [which, data] of Object.entries(rows)) {
      assert.deepEqual(await run(envelope(dm(user, `done ${data.ref} Finished it`)), d), { reply: "You have no task with that reference.", code: "not-found" }, `${which}, ${who}`)
      assert.deepEqual(db.get("crm_tasks", String(data.ref)), data, `${which}, ${who}`)
    }
  }
})

test("a teammate's done: of two rows sharing a reference, only theirs is meant, and the other is never told of (TSK-40)", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("a-hers", row("TSK-20", "Ana Teammate"))
  db.col("crm_tasks").set("b-mine", row("TSK-20", "Staff Person"))
  const { d } = ownTaskDeps(db)
  assert.deepEqual(await run(envelope(dm("USTAFF", "note TSK-20 Halfway")), d), { reply: "Noted on TSK-20.", code: "slack-note" })
  assert.deepEqual(await run(envelope(dm("USTAFF", "done TSK-20 Finished it")), d), { reply: "TSK-20 closed.", code: "slack-done" })
  assert.equal(db.get<Record<string, unknown>>("crm_tasks", "b-mine")!.status, "completed")
  assert.deepEqual(db.get("crm_tasks", "a-hers"), row("TSK-20", "Ana Teammate"))
})

test("a teammate's done: a row moved to someone else between the read and the write is not closed (TSK-40)", async () => {
  for (const [who, { user, work }] of Object.entries(OWN_TASKS)) {
    const db = new MemoryAgentDb()
    db.col("crm_tasks").set("mine", row("TSK-21", "Ana Teammate"))
    // The first read still shows it as theirs.
    const { d } = ownTaskDeps(db, { work: { tasksWhere: async () => [{ id: "mine", data: row("TSK-21", work.assignee) }] } })
    assert.deepEqual(await run(envelope(dm(user, "done TSK-21 Finished it")), d), { reply: "You have no task with that reference.", code: "not-found" }, who)
    assert.deepEqual(db.get("crm_tasks", "mine"), row("TSK-21", "Ana Teammate"), who)
  }
})

test("the founder's done in Slack is as it was: he closes a teammate's task, and is told when two rows share a reference (TSK-40)", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("hers", row("TSK-30", "Ana Teammate"))
  db.col("crm_tasks").set("one", row("TSK-31", "Ana Teammate"))
  db.col("crm_tasks").set("two", row("TSK-31", "Marcos"))
  const { d } = slackDeps(db, { person: async () => ({ ok: true, work: { ...FOUNDER, admin: true }, role: "crm_super_admin", owner: true }) })
  assert.deepEqual(await run(envelope(dm("UFOUNDER", "done TSK-30 Handled")), d), { reply: "TSK-30 closed.", code: "slack-done" })
  assert.equal((await run(envelope(dm("UFOUNDER", "done TSK-31 Handled")), d))?.code, "ambiguous")
  assert.deepEqual(await run(envelope(dm("UFOUNDER", "done TSK-999 Handled")), d), { reply: "No task has that reference.", code: "not-found" })
})

test("outside Slack an admin-role teammate still closes anyone's task, and is told when one is not theirs to note (TSK-40)", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("hers", row("TSK-32", "Ana Teammate"))
  const assistant: WorkCaller = { ...OWN_TASKS["a teammate with an admin role"].work, via: undefined }
  const deps = workDeps(db, { publishedVersion: async () => "1.12.0" })
  await assert.rejects(addTaskNote(deps, assistant, { ref: "TSK-32", note: "Following up", skill_version: "1.12.0" }), (e: unknown) => e instanceof WorkRefused && e.code === "not-yours")
  assert.deepEqual(await closeConnectorTask(deps, assistant, { ref: "TSK-32", note: "Handled", skill_version: "1.12.0" }), { ref: "TSK-32", closed: true, for_other: true })
})

test("new without a date: refused in plain words that name the date and show how to send it, and nothing is written (TSK-184)", async () => {
  const db = new MemoryAgentDb()
  const { d } = slackDeps(db)
  for (const text of ["new Call the venue", "new Call the venue due Friday"]) {
    const r = await run(envelope(dm("UFOUNDER", text)), d)
    assert.equal(r?.code, "date-required", text)
    assert.match(r!.reply!, /due date is missing/)
    assert.match(r!.reply!, /`new <title> due YYYY-MM-DD`/)
  }
  assert.equal(db.col("crm_tasks").size, 0)
  assert.match(HELP, /`new <title> due YYYY-MM-DD`/)
  assert.doesNotMatch(HELP, /\[due/, "the help no longer calls the date optional")
})

test("a repeated event_id is claimed once: the second delivery stops before any work", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_meta").set("ref_counter_TSK", { next: 1 })
  const { d, posts } = slackDeps(db)
  const body = envelope(dm("UFOUNDER", "new Once only due 2026-12-09"))
  assert.equal((await run(body, d))?.code, "slack-new")
  assert.deepEqual(await run(body, d), { reply: null, code: "duplicate-event" })
  assert.equal(db.col("crm_tasks").size, 1)
  assert.equal(posts.length, 1)
  const id = `slack-${JSON.parse(body).event_id}`
  assert.equal(db.task(id)!.state, "done")
  assert.deepEqual(db.entries(id).map((e) => e.kind), ["task_created", "run_started", "run_finished"])
  assert.equal(db.entries(id)[2].reasonCode, "slack-new")
  assert.equal(verifyChain(db.entries(id)).ok, true)
})

test("a failure replies that it didn't go through and marks the event failed; capture returns the reply without posting", async () => {
  const db = new MemoryAgentDb()
  const { d, posts } = slackDeps(db, { workDeps: async () => { throw new Error("store down") } })
  const body = envelope(dm("UFOUNDER", "tasks"))
  assert.deepEqual(await run(body, d), { reply: FAILED, code: "failed" })
  assert.deepEqual(posts.map((p) => p.text), [FAILED])
  assert.equal(db.task(`slack-${JSON.parse(body).event_id}`)!.state, "failed")

  const cap = slackDeps(new MemoryAgentDb(), { capture: true })
  assert.deepEqual(await run(envelope(dm("UFOUNDER", "help")), cap.d), { reply: HELP, code: "slack-help" })
  assert.equal(cap.posts.length, 0)
})

// ── add_task_note ───────────────────────────────────────────────────────────────────────────────────────────────────

test("add_task_note: on a task the caller owns or assigned; kept as their comment with an edit_applied entry and the note's hash", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("mine", { ref: "TSK-5", title: "Theirs to do", assigned_to: "Staff Person", status: "in_progress" })
  db.col("crm_tasks").set("byme", { ref: "TSK-6", title: "Assigned by staff", assigned_to: "Ana Teammate", assigned_by: "Staff Person", status: "not_started" })
  // A row staff put on the founder's list is his once it is there (TSK-113): not theirs to note.
  db.col("crm_tasks").set("forhim", { ref: "TSK-9", title: "Asked of the founder", assigned_to: "Marcos", assigned_by: "Staff Person", status: "not_started" })
  db.col("crm_tasks").set("other", { ref: "TSK-7", title: "Not theirs", assigned_to: "Marcos", status: "not_started" })
  db.col("crm_tasks").set("shut", { ref: "TSK-8", title: "Closed", assigned_to: "Staff Person", status: "completed" })
  const { d } = slackDeps(db)
  assert.deepEqual(await run(envelope(dm("USTAFF", "note TSK-5 Sent the deck")), d), { reply: "Noted on TSK-5.", code: "slack-note" })
  const comments = db.get<Record<string, unknown>>("crm_tasks", "mine")!.comments as Record<string, unknown>[]
  assert.equal(comments.length, 1)
  assert.equal(comments[0].content, "Progress: Sent the deck")
  assert.equal(comments[0].author_email, STAFF_EMAIL)
  const ledger = [...db.col(AGENT_TASKS_COLLECTION).values()].map((t) => t as AgentTask).find((t) => t.objective !== "slack-command")!
  const entry = db.entries(ledger.id).at(-1)!
  assert.equal(entry.kind, "edit_applied")
  assert.equal(entry.reasonCode, "task-noted")
  assert.equal(entry.hashes?.input, checkNote({ ref: "TSK-5", note: "Sent the deck", skill_version: SLACK_VIA }, SLACK_VIA).hash)

  assert.equal((await run(envelope(dm("USTAFF", "note TSK-6 result: done on my side")), d))?.code, "slack-note")
  // The founder's rows read as no task at all to anyone else, so the answer says nothing about them.
  assert.equal((await run(envelope(dm("USTAFF", "note TSK-7 butting in")), d))?.code, "not-found")
  assert.equal((await run(envelope(dm("USTAFF", "note TSK-9 following up")), d))?.code, "not-found")
  assert.equal(db.get<Record<string, unknown>>("crm_tasks", "forhim")!.comments, undefined)
  assert.equal((await run(envelope(dm("USTAFF", "note TSK-8 too late")), d))?.code, "closed")
  assert.equal((await run(envelope(dm("USTAFF", "note TSK-99 nothing")), d))?.code, "not-found")
  assert.equal(db.get<Record<string, unknown>>("crm_tasks", "other")!.comments, undefined)
})

test("the Slack provenance is for the Slack route's caller only; an assistant passing it is refused", async () => {
  const db = new MemoryAgentDb()
  db.col("crm_tasks").set("mine", { ref: "TSK-5", title: "Mine", assigned_to: "Staff Person", status: "in_progress" })
  const { via: _via, ...assistant } = STAFF
  await assert.rejects(addTaskNote(workDeps(db), assistant, { ref: "TSK-5", note: "sneaky", skill_version: SLACK_VIA }), (e: unknown) => e instanceof WorkRefused && e.code === "sop-not-loaded")
  await assert.rejects(createConnectorTask(workDeps(db), assistant, { title: "sneaky", due_date: "2026-12-09", skill_version: SLACK_VIA }), (e: unknown) => e instanceof WorkRefused)
  assert.equal(db.get<Record<string, unknown>>("crm_tasks", "mine")!.comments, undefined)
})

test("MCP: staff without the skill still see only the context tool; Chief of Staff holders get add_task_note as a write; no Slack-only tool leaks", () => {
  const staff = { email: STAFF_EMAIL, role: "crm_only" }
  assert.deepEqual(connectorToolsFor({ ...staff, skills: [] }).map((t) => t.name), [CONTEXT_TOOL.name])
  const owner = connectorToolsFor({ email: FOUNDER_EMAIL, role: "crm_super_admin", skills: ["chief-of-staff"], owner: true }).map((t) => t.name)
  for (const t of WORK_TOOLS) assert.ok(owner.includes(t.name), t.name)
  assert.equal(WORK_TOOLS.find((t) => t.name === "add_task_note")?.class, "write")
  assert.ok(!owner.some((n) => n.startsWith("slack")))
})

// ── The route's fence ───────────────────────────────────────────────────────────────────────────────────────────────

const SLACK_SET = { CONNECTOR_434_SLACK_SIGNING_SECRET: "s", CONNECTOR_434_SLACK_TEAM_ID: "T1", CONNECTOR_434_SLACK_BOT_TOKEN: "xoxb-test" }
const STAGING_PREVIEW = {
  VERCEL_ENV: "preview", GCP_PROJECT_NUMBER: "1", GCP_WORKLOAD_IDENTITY_POOL_ID: "p", GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "v",
  GCP_SERVICE_ACCOUNT_EMAIL: `x@${STAGING_PROJECT_ID}.iam.gserviceaccount.com`, FIREBASE_PROJECT_ID: "c434-staging", NEXT_PUBLIC_FIREBASE_PROJECT_ID: "c434-staging",
}

test("fence: production, or a preview wholly on staging; development and other previews refused; capture only on a preview", async () => {
  assert.deepEqual(slackFence({ VERCEL_ENV: "production", ...SLACK_SET }), { ok: true, env: "production", capture: false, signingSecret: "s", teamId: "T1", botToken: "xoxb-test" })
  // Capture is ignored in production.
  assert.equal((slackFence({ VERCEL_ENV: "production", ...SLACK_SET, CONNECTOR_434_SLACK_CAPTURE: "1" }) as { capture: boolean }).capture, false)
  assert.deepEqual(slackFence({ VERCEL_ENV: "production", ...SLACK_SET, FIREBASE_PROJECT_ID: "c434-staging" }), { ok: false, reason: "production-on-staging" })
  assert.deepEqual(slackFence({ VERCEL_ENV: "development", ...SLACK_SET }), { ok: false, reason: "development" })
  assert.deepEqual(slackFence({ VERCEL_ENV: "preview", ...SLACK_SET }), { ok: false, reason: "preview-not-on-staging" })
  assert.deepEqual(slackFence({ VERCEL_ENV: "production" }), { ok: false, reason: "not-configured" })
  const cap = slackFence({ ...STAGING_PREVIEW, CONNECTOR_434_SLACK_SIGNING_SECRET: "s", CONNECTOR_434_SLACK_TEAM_ID: "T1", CONNECTOR_434_SLACK_CAPTURE: "1" })
  assert.equal(cap.ok && cap.capture, true)
  assert.equal(cap.ok && cap.env, "preview")
  // The switch: a staging preview reads the staging store's; production its own; anything else is stopped.
  assert.equal((await readSlackControls(STAGING_PREVIEW, async () => ({ stopped: false, skills: { "chief-of-staff": "proof" } }))).stopped, false)
  assert.equal((await readSlackControls({ VERCEL_ENV: "preview" }, async () => ({ stopped: false, skills: {} }))).stopped, true)
  assert.equal((await readSlackControls({ VERCEL_ENV: "development" }, async () => ({ stopped: false, skills: {} }))).stopped, true)
  assert.equal((await readSlackControls(STAGING_PREVIEW, async () => { throw new Error("down") })).stopped, true)
})

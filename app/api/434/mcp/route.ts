/**
 * The 434 connector — the one way in for every assistant (434 build sequence V1 item 4, "the connector, widened";
 * R1; slice 1 approved by the founder 2026-11-17).
 *
 * Sign-in reuses the publisher connector's Auth0 check (lib/owned-meta-oauth.ts verifyConnectorToken) with this
 * connector's own audience, client and caller map (`CONNECTOR_434_*`) and its own scope, `434:connect`: an RS256 token
 * checked on every call, mapped to a person by its exact subject, then the admin roster gate. Unlike the publisher, any
 * active roster role may connect; what a person may run is decided per tool (lib/connector-434/tools.ts,
 * lib/connector-434/permissions.ts). Deactivating someone on the roster refuses them on their next call. Tokens are
 * short-lived: the Auth0 API's access-token lifetime is one hour; a rotating refresh token (seven-day limit, revocable
 * in Auth0) renews it (founder, 2026-11-30).
 *
 * The MCP server is built per request, after the token is checked, so each person's tool list holds only their tools.
 * Each request reads the caller's roster record (their `skill:<name>` grants) and the skill catalog; the owner holds
 * every catalog skill (lib/connector-434/permissions.ts).
 *
 * The per-person gate (who the caller is, their skills, pins and task identity) lives in lib/connector-434/dispatch.ts,
 * shared with Polí's Slack route (Polí slice 4); the write checks live in lib/connector-434/work-server.ts.
 *
 * Polí slice 2 (founder, 2026-11-30, "approve"): the working tools `my_open_tasks`, `create_task` and `save_draft` (and
 * since, `log_sent_email`, `close_task`, `log_email` and `add_task_note`) for a
 * holder of `skill:chief-of-staff` (lib/connector-434/work.ts), and one read-only tool per servable catalog skill
 * (lib/connector-434/skills.ts). Every write is an `agent_task` with ledger entries. No tool sends, posts or touches
 * money. Zod 4 comes from the `zod4` alias, as in app/api/sor/mcp/route.ts, because mcp-handler v2 needs it.
 *
 * The task tools (`update_task`, `undo_task_edit`, `hand_task_to_teammate`; To do hand-off fix, the founder's
 * "Approve", 2026-12-14) and the new inputs on the old ones are registered only while the published Chief of Staff is
 * at least TASK_TOOLS_FLOOR, so the version is read once per request for a holder of the skill. Below it the old tools
 * pass unknown inputs through, so the server refuses a new input by name rather than dropping it unseen.
 *
 * The contact tools (`read_contact`, `add_contact`, `update_contact`, `remove_contact`; TSK-116, the founder's
 * "Approve", 2026-12-24) are registered for his own sign-in only, while the published Chief of Staff is at least
 * CONTACT_TOOLS_FLOOR (lib/connector-434/contacts-server.ts). Logged by record id and outcome, never a name, an address
 * or what was searched for.
 *
 * The deal tools (`read_deal`, `create_deal`, `update_deal`; TSK-180, founder, 2026-12-27) are registered for the founder's
 * sign-in and for a holder of `connector:deals`, while the published Chief of Staff is at least DEAL_TOOLS_FLOOR
 * (lib/connector-434/deals-server.ts). Logged by record id and outcome, never a client, a title or an amount.
 *
 * Refuses every call outside Production, and in Production until its `CONNECTOR_434_*` settings exist. They were set
 * once agent hardening SEC-1 to SEC-5 closed (2026-11-18).
 */
import type { AuthInfo } from "@modelcontextprotocol/server"
import { createMcpHandler, withMcpAuth } from "mcp-handler"
import { z } from "zod4"
import { authorizeAdminSignIn } from "@/lib/auth"
import { loadConnectorConfig, remoteJwks, verifyConnectorToken } from "@/lib/owned-meta-oauth"
import { getOne } from "@/lib/sor/read"
import { BRAND_VOICE_KEY, brandVoiceOf, build434Context, contextProblems } from "@/lib/connector-434/context"
import { CONNECTOR_434_ENV_PREFIX, CONNECTOR_434_HANDLER_OPTIONS, CONNECTOR_434_SCOPE, CONTEXT_TOOL, callerOf, connectorToolsFor, type Caller434, type SkillTool434, type Tool434 } from "@/lib/connector-434/tools"
import { catalogCommit, logCall, personOf, readCatalog, type Person } from "@/lib/connector-434/dispatch"
import { NOTE_KINDS, TASK_BRANDS, TASK_PRIORITIES, WORK_SKILL, WorkRefused, contactToolsOffered, dealToolsOffered, taskToolsOffered } from "@/lib/connector-434/work"
import { addContact, liveContactDeps, readContact, removeContact, updateContact } from "@/lib/connector-434/contacts-server"
import { CONTACT_ACTIONS, loggableId } from "@/lib/connector-434/contacts"
import { createDeal, liveDealDeps, readDeal, updateDeal } from "@/lib/connector-434/deals-server"
import { DEAL_SOURCES, DEAL_STAGES, OPEN_DEAL_STAGES } from "@/lib/connector-434/deals"
import { ASSISTANT_IDS } from "@/lib/next-owner"
import { MANIFEST_FILE, servedSkillOf, SOP_FILE, SOP_NOT_LOADED, type ServedSkill } from "@/lib/connector-434/sop"
import { isReadable, READ_SKILL_FILE, skillPayload } from "@/lib/connector-434/skill-files"
import { BRAND_PROFILE_SKILL, READ_BRAND_PROFILE, brandProfileRead } from "@/lib/connector-434/brand-profile"
import { READ_RULE_SOURCE, RULE_SOURCE_KEYS, WHOLE_DOCUMENT, readRuleSource } from "@/lib/connector-434/rule-source"
import { BRAND_ID } from "@/lib/content-pipeline/profile-store"
import type { Skill, SkillFiles } from "@/lib/skills/loader"
import { addTaskNote, closeConnectorTask, createConnectorTask, handTaskToTeammate, listMyOpenTasks, liveWorkDeps, logEmail, logSentEmail, saveConnectorDraft, undoConnectorTaskEdit, updateConnectorTask, type WorkCaller } from "@/lib/connector-434/work-server"

export const runtime = "nodejs"
export const maxDuration = 30

const text = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
})

async function contextTool(caller: Caller434) {
  let voice = null
  try {
    // The voice file is stored with the policy documents, an internal collection; only this one row is read, and it
    // passes the content check before it leaves.
    voice = brandVoiceOf((await getOne("policy_documents", BRAND_VOICE_KEY, "internal")).data)
  } catch (error) {
    console.error("[connector-434] brand voice read failed; serving without it:", error)
  }
  const context = build434Context(voice)
  const problems = contextProblems(context)
  if (problems.length) {
    console.error("[connector-434] context refused:", problems.join("; "))
    return text({ error: "The 434 context failed its content check and was not sent." }, true)
  }
  console.info("[connector-434] call", JSON.stringify({ tool: CONTEXT_TOOL.name, role: caller.role, ...(caller.client ? { client: caller.client } : {}) }))
  return text(context)
}

const log = logCall

/**
 * An owner read (Polí slice 3): the Ask panel's readers, as the owner sees the admin. The session is the connector's
 * verified sign-in (Auth0 token, allow-listed subject, the admin gate), so the founder guard sees a verified address.
 * Logged by tool, and `logged` when it says which read it was, never what was read.
 */
async function ownerRead(tool: string, p: Person, fn: (data: import("@/lib/ask/run").AskData) => Promise<unknown>, logged: Record<string, unknown> = {}) {
  if (!p.caller.owner) {
    log(tool, p.caller, { refused: "not-owner" })
    return text({ error: "Only the owner can read the CRM through the connector." }, true)
  }
  try {
    const [{ liveAskData }, { viewerOf }] = await Promise.all([import("@/lib/ask/server"), import("@/lib/core-model/route-helpers")])
    const session = { email: p.caller.email, name: "", role: p.caller.role as never, authProvider: "google" as never, emailVerified: true }
    const out = await fn(liveAskData(session, await viewerOf(session)))
    log(tool, p.caller, logged)
    return text(out)
  } catch (error) {
    console.error(`[connector-434] ${tool} failed:`, error instanceof Error ? error.message : error)
    return text({ error: "That could not be read." }, true)
  }
}

/**
 * The Chief of Staff as the connector serves it now (lib/connector-434/sop.ts): read live from 434-context at the
 * founder's pin of `chief-of-staff` when there is one, otherwise at the catalog's commit on `main`, checked against the
 * pin. Null when it cannot be read or is inconsistent: then the skill tool serves nothing and every write is refused.
 * Read once per request; content at a commit is cached by commit (lib/skills/source.ts).
 */
async function readServedChief(): Promise<{ served: ServedSkill; skill: Skill; files: SkillFiles; commit: string; pinned: boolean } | null> {
  try {
    const [{ readPin }, { readSkillAt }, { fingerprint, parseSkill }] = await Promise.all([import("@/lib/agent/intake-server"), import("@/lib/skills/source"), import("@/lib/skills/loader")])
    const pin = await readPin(WORK_SKILL)
    if (!pin?.commit) await readCatalog()
    const commit = pin?.commit ?? catalogCommit()
    if (!commit) return null
    const files = await readSkillAt(WORK_SKILL, commit)
    if (pin && fingerprint(files) !== pin.sha256) throw new Error("the skill does not match its pin")
    const parsed = parseSkill(files, { folder: WORK_SKILL })
    if (!parsed.ok) throw new Error(parsed.problems.join("; "))
    const served = servedSkillOf(files, parsed.skill.metadata, parsed.skill.body)
    if (!served) throw new Error("the SOP, the manifest or their versions are missing or differ")
    return { served, skill: parsed.skill, files, commit, pinned: !!pin }
  } catch (error) {
    console.error("[connector-434] chief-of-staff unreadable; writes refused:", error instanceof Error ? error.message : error)
    return null
  }
}

/** The served version, read at most once per request. */
function publishedVersionOnce(): () => Promise<string | null> {
  let read: Promise<string | null> | null = null
  return () => (read ??= readServedChief().then((r) => r?.served.version ?? null))
}

/**
 * A working tool's call: refused plainly, logged by tool and code only, with the assistant it says it is (a known skill
 * id). The caller carries their role and the client their token proves, for what they may see and for the stamps.
 */
async function work<T>(tool: string, p: Person, fn: (w: WorkCaller) => Promise<T>, logged: (r: T) => Record<string, unknown> = () => ({}), assistant?: unknown) {
  if (!p.work) {
    log(tool, p.caller, { refused: "no-roster-identity" }, assistant)
    return text({ error: "Your roster record has no name or id, so nothing can be assigned to you. Ask the founder." }, true)
  }
  try {
    const result = await fn({ ...p.work, role: p.caller.role, ...(p.caller.client ? { client: p.caller.client } : {}) })
    log(tool, p.caller, logged(result), assistant)
    return text(result)
  } catch (error) {
    if (error instanceof WorkRefused) {
      log(tool, p.caller, { refused: error.code, ...(error.record ? { id: error.record } : {}) }, assistant)
      return text({ error: error.message, code: error.code }, true)
    }
    console.error(`[connector-434] ${tool} failed:`, error instanceof Error ? error.message : error)
    return text({ error: "It failed. Nothing was written." }, true)
  }
}

/**
 * A catalog skill's procedure. Runs nothing. At its pinned commit, checked against the pin; for the owner, an unpinned
 * skill is read at the catalog's commit (exams gate only unattended runs and other people; founder, 2026-11-30).
 */
async function skillTool(t: SkillTool434, p: Person) {
  if (t.skill === WORK_SKILL) return chiefTool(t, p)
  try {
    const r = await readHeldSkill(t.skill, p)
    const out = skillPayload(r.skill, r.files)
    if (!out.ok) throw new Error(out.problems.join("; "))
    log(t.name, p.caller)
    return text({ skill: t.skill, version: r.version, commit: r.commit, pinned: r.pinned, ...out.payload })
  } catch (error) {
    console.error(`[connector-434] ${t.name} failed:`, error instanceof Error ? error.message : error)
    return text({ error: "The skill could not be read at its pinned version." }, true)
  }
}

/**
 * A skill the caller holds and may load (lib/connector-434/skills.ts servableSkills and their grants), read at its pin
 * and checked against it, or, unpinned, at the catalog's commit. The one reader for skill tools and read_skill_file,
 * so both see the same files.
 */
async function readHeldSkill(name: string, p: Person): Promise<{ skill: Skill; files: SkillFiles; commit: string; pinned: boolean; version: string | null }> {
  const entry = p.servable.find((s) => s.name === name)
  if (!entry || !p.caller.skills.includes(name)) throw new WorkRefused("You do not hold that skill on the connector.", "not-held")
  const pin = p.pins.get(name)
  const commit = pin?.commit ?? catalogCommit()
  if (!commit) throw new Error("the skill is not pinned and the catalog commit is unknown")
  const [{ readSkillAt }, { fingerprint, parseSkill }] = await Promise.all([import("@/lib/skills/source"), import("@/lib/skills/loader")])
  const files = await readSkillAt(name, commit)
  if (pin && fingerprint(files) !== pin.sha256) throw new Error("the skill does not match its pin")
  const parsed = parseSkill(files, { folder: name })
  if (!parsed.ok) throw new Error(parsed.problems.join("; "))
  return { skill: parsed.skill, files, commit, pinned: !!pin, version: entry.version }
}

/** read_skill_file: one more file of a skill the caller holds, as the in-app engine's read_skill_file (lib/skills/loader.ts). */
async function readSkillFileTool(p: Person, skill: string, path: string) {
  try {
    const r = await readHeldSkill(skill, p)
    if (!isReadable(r.skill, path)) {
      log(READ_SKILL_FILE, p.caller, { skill, refused: "not-a-file" })
      return text({ skill, path, error: "No such file in this skill. Use a path its skill tool listed under other_files; SKILL.md and scripts are not read here." }, true)
    }
    log(READ_SKILL_FILE, p.caller, { skill, path })
    return text({ skill, commit: r.commit, path, content: r.files[path] })
  } catch (error) {
    if (error instanceof WorkRefused) {
      log(READ_SKILL_FILE, p.caller, { skill, refused: error.code })
      return text({ error: error.message, code: error.code }, true)
    }
    console.error(`[connector-434] ${READ_SKILL_FILE} failed:`, error instanceof Error ? error.message : error)
    return text({ error: "The file could not be read at the skill's pinned version." }, true)
  }
}

/**
 * read_brand_profile (lib/connector-434/brand-profile.ts): a brand's current published profile, read fresh from the
 * database, only for a caller the connector serves brand-content-production to. Reads only. Logged by brand and
 * version, never the profile.
 */
async function brandProfileTool(p: Person, brandId: string, includeLook: boolean) {
  if (!p.caller.skills.includes(BRAND_PROFILE_SKILL) || !p.servable.some((s) => s.name === BRAND_PROFILE_SKILL)) {
    log(READ_BRAND_PROFILE, p.caller, { refused: "not-held" })
    return text({ error: "You do not hold the brand-content-production skill on the connector.", code: "not-held" }, true)
  }
  try {
    const { firestoreBrandProfiles } = await import("@/lib/firestore-brand-profiles")
    const id = brandId.trim()
    const doc = BRAND_ID.test(id) ? await firestoreBrandProfiles().get(id) : null
    const r = brandProfileRead(id, doc, { owner: !!p.caller.owner, includeLook })
    if (!r.ok) {
      log(READ_BRAND_PROFILE, p.caller, { brand: id, refused: r.code })
      return text({ error: r.message, code: r.code }, true)
    }
    log(READ_BRAND_PROFILE, p.caller, { brand: id, version: r.payload.version_id, look: includeLook })
    return text(r.payload)
  } catch (error) {
    console.error(`[connector-434] ${READ_BRAND_PROFILE} failed:`, error instanceof Error ? error.message : error)
    return text({ error: "The brand profile could not be read." }, true)
  }
}

/**
 * read_rule_source (lib/connector-434/rule-source.ts): one of five governing documents, or a section of one, read from
 * 434-context at `main`'s commit, for the owner only. Logged by document, version and commit, never the text.
 */
async function ruleSourceTool(p: Person, doc: string, section?: string) {
  const { resolveCommit, readFileAt } = await import("@/lib/skills/source")
  const r = await readRuleSource(p.caller, { doc, section }, { resolveCommit, readFileAt })
  log(READ_RULE_SOURCE, p.caller, r.logged)
  return text(r.body, !r.ok)
}

/**
 * The Chief of Staff: its SKILL.md, SOP and manifest inline, with the published version every write must carry (founder,
 * 2026-12-02, Slice A). SKILL.md names the SOP and does not restate it, so the SOP must travel with it.
 */
async function chiefTool(t: SkillTool434, p: Person) {
  const r = await readServedChief()
  if (!r) {
    log(t.name, p.caller, { refused: "sop-unavailable" })
    return text({ error: `The Chief of Staff SOP could not be read at its published version. Write nothing: give the person only the brief, flagged "${SOP_NOT_LOADED}".` }, true)
  }
  // The SOP and the manifest load with it whether or not SKILL.md marks them (lib/connector-434/skill-files.ts).
  const out = skillPayload(r.skill, r.files, [SOP_FILE, MANIFEST_FILE])
  if (!out.ok) {
    log(t.name, p.caller, { refused: "sop-unavailable" })
    return text({ error: `The Chief of Staff could not be served (${out.problems.join("; ")}). Write nothing: give the person only the brief, flagged "${SOP_NOT_LOADED}".` }, true)
  }
  log(t.name, p.caller, { version: r.served.version })
  return text({
    skill: WORK_SKILL,
    version: r.served.version,
    commit: r.commit,
    pinned: r.pinned,
    read_first: `State this version (${r.served.version}) first. Follow the SOP under "files"; it is the procedure, and SKILL.md does not restate it. Pass skill_version "${r.served.version}" on every write: any other version is refused.`,
    ...out.payload,
  })
}

const VERSION_ARG = z.string().describe("The version skill_chief_of_staff returned, e.g. 1.6.8. A write with any other version, or none, is refused.")
const annotations = (t: Tool434) => ({ readOnlyHint: t.readOnly, destructiveHint: t.destructive === true, openWorldHint: false })

// The task tools' inputs (from TASK_TOOLS_FLOOR). Each is checked again by the server; these only describe them.
const ASSISTANT_ARG = z.enum(ASSISTANT_IDS as unknown as [string, ...string[]]).describe("Which assistant you are: your skill id (chief-of-staff for Polí, build-coordinator for the build coordinator).")
const NEXT_OWNER_ARG = z.strictObject({
  kind: z.enum(["owner", "agent", "person"]),
  agent: z.string().optional().describe("For kind agent: the skill id, e.g. build-coordinator."),
  name: z.string().optional().describe("For kind person: the name of someone outside 434 (never a teammate)."),
  person_id: z.string().optional().describe("For kind person: their People record's id, when there is one."),
}).nullable().describe("Who acts next: { kind: \"agent\", agent } or { kind: \"person\", name, person_id? }; { kind: \"owner\" } or null for the task's owner. The server records who set it.")
const WEB_LINKS_ARG = z.array(z.string()).describe("The task's https record links, the full list: Gmail, Google Docs, Drive or Calendar, GitHub, claude.ai, 434media.com or vercel.com; at most 10. Any other link goes in a note as text.")
const REF_ARG = z.string().describe("The task's reference, e.g. TSK-142.")

// What create_deal and update_deal both set. Each is checked again by the server (lib/connector-434/deals.ts).
const DEAL_ARGS = {
  value: z.number().min(0).optional().describe("What the deal is worth, in dollars, as a number."),
  source: z.enum(DEAL_SOURCES).optional().describe("How it came to us."),
  next_step: z.string().optional().describe("The next step, in one line."),
  next_step_date: z.string().optional().describe("When the next step is due: YYYY-MM-DD, a real date, at most five years ahead."),
  web_links: z.array(z.string()).optional().describe("The deal's https links, the full list: Gmail, Google Docs, Drive or Calendar, GitHub, claude.ai, 434media.com or vercel.com; at most 10. A link the deal already holds may stay, wherever it goes."),
}

/**
 * An input schema: with the task tools on, the shape plus the inputs that come with them; below the floor, the shape
 * as before, passing unknown inputs through so the server refuses a new one by name (lib/connector-434/work-server.ts).
 */
function shapeOf<S extends z.ZodRawShape, E extends z.ZodRawShape>(taskTools: boolean, shape: S, extra: E) {
  // Typed as the wider shape either way: below the floor the extra inputs arrive unchecked, and the server refuses them.
  return (taskTools ? z.object({ ...shape, ...extra }) : z.object(shape).loose()) as unknown as z.ZodObject<S & E>
}

/** What a contact or deal call logs: the record's id and the outcome, and nothing else about the person or the deal. */
const contactLogged = (id: string, outcome: string) => ({ ...(loggableId(id) ? { id } : {}), outcome })

/** One MCP server for one caller, holding only that caller's tools. */
async function serverFor(p: Person) {
  const published = publishedVersionOnce()
  // The task tools come with the Chief of Staff version that documents them (review H3): read once, for a holder only.
  const taskTools = p.caller.skills.includes(WORK_SKILL) ? taskToolsOffered(await published()) : false
  const founder = p.work?.actor === "founder"
  const contactTools = founder && p.caller.skills.includes(WORK_SKILL) ? contactToolsOffered(await published()) : false
  const dealTools = (founder || p.work?.deals === true) && p.caller.skills.includes(WORK_SKILL) ? dealToolsOffered(await published()) : false
  return createMcpHandler((server) => {
    for (const tool of connectorToolsFor(p.caller, p.servable, { taskTools, founder, contactTools, dealTools })) {
      const meta = { title: tool.title, description: tool.description, annotations: annotations(tool) }
      if (tool.name === CONTEXT_TOOL.name) {
        server.registerTool(tool.name, meta, async () => contextTool(p.caller))
      } else if (tool.name === "my_open_tasks") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: shapeOf(taskTools, {
            ref: z.string().optional().describe("One task's reference, e.g. TSK-142."),
            cursor: z.string().optional().describe("The next_cursor the last call returned, for the next page. Leave it out for the first page."),
          }, {
            next_owner: z.strictObject({ kind: z.enum(["owner", "agent", "person"]), agent: z.string().optional() }).optional()
              .describe("Only the tasks whose next owner is this: { kind: \"owner\" }, { kind: \"person\" } or { kind: \"agent\", agent: <skill id> }. Pass the same filter with each cursor."),
          }),
        }, async (args) => {
          const { ref, cursor, next_owner } = args as { ref?: string; cursor?: string; next_owner?: unknown }
          return work(tool.name, p, async (w) => listMyOpenTasks(await liveWorkDeps(published), w, ref, cursor, next_owner),
            (r) => ({ count: r.returned, total_open: r.total_open, paged: !!cursor, more: !!r.next_cursor, can_send: r.can_send, deferred: r.deferred, ...(next_owner ? { filtered: true } : {}), ...(r.read_capped ? { read_capped: true } : {}) }))
        })
      } else if (tool.name === "create_task") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: shapeOf(taskTools, {
            title: z.string().describe("What needs doing, at most 140 characters."),
            description: z.string().optional().describe("Context and the hand-off: next owner, due date, what brings it back."),
            // Optional here so a call without it reaches the server, whose refusal names the missing date in plain words.
            due_date: z.string().optional().describe("Required: the day it is due, YYYY-MM-DD. Every task has one."),
            priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
            brand: z.enum(TASK_BRANDS as [string, ...string[]]).optional(),
            skill_version: VERSION_ARG,
            source_key: z.string().optional().describe("The item's own id, e.g. the email thread id, so it is never raised twice."),
          }, { next_owner: NEXT_OWNER_ARG.optional(), web_links: WEB_LINKS_ARG.optional(), assistant: ASSISTANT_ARG.optional() }),
        }, async (args) => work(tool.name, p, async (w) => createConnectorTask(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref }), args.assistant))
      } else if (tool.name === "save_draft") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: shapeOf(taskTools, {
            ref: z.string().describe("The task's reference, e.g. TSK-142."),
            subject: z.string().optional(),
            body: z.string().describe("The reply, in the person's voice, ending with the footer the skill names."),
            skill_version: VERSION_ARG,
            thread_url: z.string().optional().describe("The Gmail thread's https://mail.google.com/ link, so To do can open it."),
          }, { assistant: ASSISTANT_ARG.optional() }),
        }, async (args) => work(tool.name, p, async (w) => saveConnectorDraft(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref }), args.assistant))
      } else if (tool.name === "log_sent_email") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: shapeOf(taskTools, {
            ref: z.string().describe("The task's reference, e.g. TSK-142."),
            to: z.array(z.string()).describe("The recipients' addresses, as sent."),
            cc: z.array(z.string()).optional(),
            subject: z.string(),
            text: z.string().describe("The full text exactly as sent."),
            sent_at: z.string().describe("When Gmail sent it, as an ISO time."),
            gmail_message_id: z.string().describe("The sent message's id from Gmail."),
            thread_url: z.string().optional().describe("The Gmail thread's https://mail.google.com/ link."),
            skill_version: VERSION_ARG,
          }, { assistant: ASSISTANT_ARG.optional() }),
        }, async (args) => work(tool.name, p, async (w) => logSentEmail(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref, completed: r.completed, repeat: r.repeat, flags: r.flags }), args.assistant))
      } else if (tool.name === "close_task") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: shapeOf(taskTools, {
            ref: z.string().describe("The task's reference, e.g. TSK-142."),
            note: z.string().describe("Why it is closed, in a sentence, e.g. \"On auto-replenish with the vendor.\""),
            skill_version: VERSION_ARG,
          }, { assistant: ASSISTANT_ARG.optional() }),
        }, async (args) => work(tool.name, p, async (w) => closeConnectorTask(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref, for_other: r.for_other }), args.assistant))
      } else if (tool.name === "add_task_note") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: shapeOf(taskTools, {
            ref: z.string().describe("The task's reference, e.g. TSK-142."),
            note: z.string().describe("The note, in a sentence or two."),
            kind: z.enum(NOTE_KINDS).optional().describe("progress (the default) or result."),
            skill_version: VERSION_ARG,
          }, { assistant: ASSISTANT_ARG.optional() }),
        }, async (args) => work(tool.name, p, async (w) => addTaskNote(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref, kind: r.kind }), args.assistant))
      } else if (tool.name === "update_task") {
        // Strict: a field outside the allow-list is refused by name before the handler runs, and the server refuses it
        // again by name (lib/connector-434/work.ts checkUpdate), whoever calls it.
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            ref: REF_ARG,
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
            note: z.string().optional().describe("Why, in a sentence or two; kept on the task as your comment. Required to reopen a closed one."),
            description_hash: z.string().optional().describe("With description: the description_hash my_open_tasks returned when you read the task with ref."),
            due_date: z.string().optional().describe("YYYY-MM-DD: a real date, at most five years ahead. Never cleared."),
            next_owner: NEXT_OWNER_ARG.optional(),
            status: z.string().optional().describe("not_started, in_progress or blocked. To complete a task, use close_task. To put one off, keep it open and change due_date."),
            priority: z.enum(TASK_PRIORITIES).optional(),
            title: z.string().optional().describe("One line, at most 140 characters."),
            description: z.string().optional().describe("The whole new description (it replaces the old one); needs description_hash."),
            web_links: WEB_LINKS_ARG.optional(),
            opportunity: z.string().optional().describe("An opportunity's reference, e.g. OPP-1045, or \"\" to remove the link."),
            brand: z.string().optional().describe(`One of ${TASK_BRANDS.join(", ")}.`),
          }),
        }, async (args) => work(tool.name, p, async (w) => updateConnectorTask(await liveWorkDeps(published), w, args),
          (r) => ({ ref: r.ref, fields: r.changes.map((c) => c.field), reopened: r.reopened, noted: r.noted }), args.assistant))
      } else if (tool.name === "undo_task_edit") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            edit_id: z.string().max(220).describe("The edit_id update_task or hand_task_to_teammate returned."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => undoConnectorTaskEdit(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref, fields: r.fields }), args.assistant))
      } else if (tool.name === "hand_task_to_teammate") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            ref: REF_ARG,
            to: z.string().describe("The teammate's name as the roster has it."),
            founder_approval: z.string().describe("The founder's words in this conversation approving the hand-off, quoted exactly (2 to 500 characters)."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => handTaskToTeammate(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref, fields: r.changes.map((c) => c.field) }), args.assistant))
      } else if (tool.name === "read_deal") {
        // The deal tools are strict too: an owner, an amount of another kind, an archive mark or any other field is refused.
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            id: z.string().optional().describe("One deal, by the id a search or the CRM gave."),
            query: z.string().optional().describe("Words from the client, the title or the brand, or a reference, e.g. OPP-1045. Give id or query, not both."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => readDeal(await liveDealDeps(published), w, args),
          (r) => ("deal" in r ? contactLogged(r.deal.id, "read") : { outcome: "searched", matched: r.matched }), args.assistant))
      } else if (tool.name === "create_deal") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            client: z.string().describe("The client's company name, or their account's id when the name fits more than one."),
            title: z.string().describe("The work, in one line, e.g. \"Spring recruiting film\"."),
            brand: z.enum(TASK_BRANDS as [string, ...string[]]),
            stage: z.enum(OPEN_DEAL_STAGES as [string, ...string[]]).optional().describe("discovery (the default) or proposal."),
            ...DEAL_ARGS,
            different_work: z.boolean().optional().describe("true only after possible-duplicate, when the person says it is different work."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => createDeal(await liveDealDeps(published), w, args), (r) => contactLogged(r.id, "created"), args.assistant))
      } else if (tool.name === "update_deal") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            id: z.string().describe("The deal's id, from read_deal."),
            revision: z.string().describe("The revision read_deal returned for this deal."),
            client: z.string().optional().describe("The client's company name, or their account's id when the name fits more than one."),
            title: z.string().optional().describe("The work, in one line."),
            brand: z.enum(TASK_BRANDS as [string, ...string[]]).optional(),
            stage: z.enum(DEAL_STAGES as [string, ...string[]]).optional().describe("discovery, proposal, closed_won or closed_lost."),
            ...DEAL_ARGS,
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => updateDeal(await liveDealDeps(published), w, args),
          (r) => ({ ...contactLogged(r.id, r.changed.length ? "updated" : "no-change"), fields: r.changed }), args.assistant))
      } else if (tool.name === "read_contact") {
        // The contact tools are strict too: consent, stage, source, country or any other field is refused by name.
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            id: z.string().optional().describe("One contact, by the id a search or the CRM gave."),
            query: z.string().optional().describe("Words from a name, email, title or company, or at least four digits of a phone. Give id or query, not both."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => readContact(await liveContactDeps(published), w, args),
          (r) => ("contact" in r ? contactLogged(r.contact.id, "read") : { outcome: "searched", matched: r.matched }), args.assistant))
      } else if (tool.name === "add_contact") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            name: z.string().describe("The person's full name."),
            email: z.string().optional(),
            phone: z.string().optional(),
            title: z.string().optional().describe("Their job title."),
            company: z.string().optional().describe("Their company's name."),
            company_website: z.string().optional().describe("The company's own site, e.g. example.com. Give it when the name alone could mean more than one company."),
            different_person: z.boolean().optional().describe("true only after possible-duplicate, when the founder says it is someone else."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => addContact(await liveContactDeps(published), w, args), (r) => contactLogged(r.id, "added"), args.assistant))
      } else if (tool.name === "update_contact") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            id: z.string().describe("The contact's id, from read_contact."),
            revision: z.string().describe("The revision read_contact returned."),
            name: z.string().optional(),
            emails: z.array(z.string()).optional().describe("The full list, the main one first. It replaces the old list."),
            phones: z.array(z.string()).optional().describe("The full list. It replaces the old list."),
            title: z.string().optional().describe("Their job title, or \"\" to clear it."),
            company: z.string().optional().describe("Their company's name, or \"\" to remove it. A new one replaces the old one."),
            company_website: z.string().optional().describe("With company: its own site, e.g. example.com."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => updateContact(await liveContactDeps(published), w, args),
          (r) => ({ ...contactLogged(r.id, r.changed.length ? "updated" : "no-change"), fields: r.changed }), args.assistant))
      } else if (tool.name === "remove_contact") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.strictObject({
            id: z.string().describe("The contact's id, from read_contact."),
            action: z.enum(CONTACT_ACTIONS).describe("remove (into the Removed list) or restore (back to the CRM)."),
            skill_version: VERSION_ARG,
            assistant: ASSISTANT_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => removeContact(await liveContactDeps(published), w, args),
          (r) => contactLogged(r.id, r.already ? `already-${r.action}d` : `${r.action}d`), args.assistant))
      } else if (tool.name === "log_email") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: shapeOf(taskTools, {
            to: z.array(z.string()).describe("The recipients' addresses, as sent. The first is the contact it is logged on."),
            cc: z.array(z.string()).optional(),
            subject: z.string(),
            text: z.string().describe("The full text exactly as sent."),
            sent_at: z.string().describe("When Gmail sent it, as an ISO time."),
            gmail_message_id: z.string().describe("The sent message's id from Gmail."),
            thread_url: z.string().optional().describe("The Gmail thread's https://mail.google.com/ link."),
            skill_version: VERSION_ARG,
          }, { assistant: ASSISTANT_ARG.optional() }),
        }, async (args) => work(tool.name, p, async (w) => logEmail(await liveWorkDeps(published), w, args), (r) => ({ repeat: r.repeat, flags: r.flags }), args.assistant))
      } else if (tool.name === READ_SKILL_FILE) {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            skill: z.string().max(64).describe("The skill's name, e.g. 434-intake-qualification."),
            path: z.string().max(300).describe("The file's path inside the skill, as listed under other_files, e.g. references/policy.md."),
          }),
        }, async ({ skill, path }) => readSkillFileTool(p, skill, path))
      } else if (tool.name === READ_BRAND_PROFILE) {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            brand_id: z.string().max(31).describe("The brand's id, e.g. milcity."),
            include_look: z.boolean().optional().describe("Add the brand book generated from the brand's visual standard."),
          }),
        }, async ({ brand_id, include_look }) => brandProfileTool(p, brand_id, !!include_look))
      } else if (tool.name === READ_RULE_SOURCE) {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            doc: z.enum(RULE_SOURCE_KEYS).describe("Which document."),
            section: z.string().max(200).optional().describe(`A section by its number (e.g. 7.1) or its heading. Leave it out for the version and the headings; "${WHOLE_DOCUMENT}" for the whole document.`),
          }),
        }, async ({ doc, section }) => ruleSourceTool(p, doc, section))
      } else if ("skill" in tool) {
        server.registerTool(tool.name, meta, async () => skillTool(tool as SkillTool434, p))
      } else if (tool.name === "find") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            query: z.string().min(1).max(200).optional().describe("Words to look for, or a reference such as TSK-142 or OPP-1045. Needed unless due_followups is true."),
            kinds: z.array(z.enum(["people", "organizations", "opportunities", "tasks"])).optional().describe("Which kinds of record; all when omitted."),
            due_followups: z.boolean().optional().describe("true lists every open deal, client and lead whose follow-up date is today or past. Leave query out."),
          }),
        }, async ({ query, kinds, due_followups }) => {
          if (due_followups) return ownerRead(tool.name, p, async (data) => data.dueFollowups!(), { due_followups: true })
          if (!query) return text({ error: "Give a query, or due_followups: true." }, true)
          return ownerRead(tool.name, p, async (data) => data.find(query, kinds?.length ? kinds : ["people", "organizations", "opportunities", "tasks"]))
        })
      } else if (tool.name === "finance_snapshot") {
        server.registerTool(tool.name, meta, async () => ownerRead(tool.name, p, async (data) => data.finance!()))
      }
    }
  }, CONNECTOR_434_HANDLER_OPTIONS)
}

let jwks: { url: string; get: ReturnType<typeof remoteJwks> } | null = null

async function gated(req: Request) {
  if (process.env.VERCEL_ENV !== "production") return Response.json({ error: "The 434 connector runs only in Production" }, { status: 423 })
  const { config, problems } = loadConnectorConfig(process.env, CONNECTOR_434_ENV_PREFIX, { multiClient: true })
  if (!config) {
    console.error("[connector-434] not configured:", problems.join(","))
    return Response.json({ error: "The 434 connector is not switched on" }, { status: 503 })
  }
  if (!jwks || jwks.url !== config.jwksUrl) jwks = { url: config.jwksUrl, get: remoteJwks(config.jwksUrl) }
  const keys = jwks
  return withMcpAuth(async (authed: Request) => {
    const caller = callerOf(authed.auth as AuthInfo & { extra?: Record<string, unknown> })
    if (!caller) return Response.json({ error: "Not signed in to the 434 connector" }, { status: 401 })
    return (await serverFor(await personOf(caller)))(authed)
  }, (_req, bearer) => verifyConnectorToken(bearer, {
    config, jwks: keys.get, scopes: [CONNECTOR_434_SCOPE],
    authorize: (email) => authorizeAdminSignIn(email, "google"),
    // Any active roster role may connect; each tool decides what the person may run.
    sendCapable: async () => true,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    onRefuse: (reason) => console.warn("[connector-434] refused:", reason),
  // `434:connect` is enforced by verifyConnectorToken (scopes) and callerOf, not by `requiredScopes`: naming it there
  // puts scope="434:connect" in the 401 challenge, and a client then asks for that scope alone and never gets the
  // refresh token that `offline_access` in the metadata's scopes_supported requests.
  }), { required: true, resourceMetadataPath: "/api/434/oauth-protected-resource" })(req)
}

export { gated as GET, gated as POST }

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
 * Polí slice 2 (founder, 2026-11-30, "approve"): the working tools `my_open_tasks`, `create_task` and `save_draft` (and
 * since, `log_sent_email`, `close_task` and `log_email`) for a
 * holder of `skill:chief-of-staff` (lib/connector-434/work.ts), and one read-only tool per servable catalog skill
 * (lib/connector-434/skills.ts). Every write is an `agent_task` with ledger entries. No tool sends, posts or touches
 * money. Zod 4 comes from the `zod4` alias, as in app/api/sor/mcp/route.ts, because mcp-handler v2 needs it.
 *
 * Ships switched off. It refuses every call outside Production, and in Production until its `CONNECTOR_434_*`
 * settings exist. Those are set only after agent hardening SEC-1 to SEC-5 closes (build sequence item 4).
 */
import type { AuthInfo } from "@modelcontextprotocol/server"
import { createMcpHandler, withMcpAuth } from "mcp-handler"
import { z } from "zod4"
import { authorizeAdminSignIn } from "@/lib/auth"
import { founderEmails } from "@/lib/founder-guard"
import { loadConnectorConfig, remoteJwks, verifyConnectorToken } from "@/lib/owned-meta-oauth"
import { getOne } from "@/lib/sor/read"
import { BRAND_VOICE_KEY, brandVoiceOf, build434Context, contextProblems } from "@/lib/connector-434/context"
import { CONNECTOR_434_ENV_PREFIX, CONNECTOR_434_SCOPE, CONTEXT_TOOL, callerOf, connectorToolsFor, type Caller434, type SkillTool434, type Tool434 } from "@/lib/connector-434/tools"
import { isConnectorOwner, permittedSkills, readRosterEntry } from "@/lib/connector-434/permissions"
import { catalogSkills, servableSkills, type CatalogSkill } from "@/lib/connector-434/skills"
import { CLOSE_ANY_ROLES, TASK_BRANDS, WORK_SKILL, WorkRefused } from "@/lib/connector-434/work"
import { MANIFEST_FILE, servedSkillOf, SOP_FILE, SOP_NOT_LOADED, type ServedSkill } from "@/lib/connector-434/sop"
import { isReadable, READ_SKILL_FILE, skillPayload } from "@/lib/connector-434/skill-files"
import { BRAND_PROFILE_SKILL, READ_BRAND_PROFILE, brandProfileRead } from "@/lib/connector-434/brand-profile"
import { BRAND_ID } from "@/lib/content-pipeline/profile-store"
import type { Skill, SkillFiles } from "@/lib/skills/loader"
import { closeConnectorTask, createConnectorTask, listMyOpenTasks, liveWorkDeps, logEmail, logSentEmail, saveConnectorDraft, type WorkCaller } from "@/lib/connector-434/work-server"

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

const log = (tool: string, caller: Caller434, extra: Record<string, unknown> = {}) =>
  console.info("[connector-434] call", JSON.stringify({ tool, role: caller.role, ...(caller.client ? { client: caller.client } : {}), ...extra }))

/** The catalog, read through the read-only GitHub App and kept five minutes; unreadable means no skills (fails closed). */
let catalogCache: { at: number; skills: CatalogSkill[]; commit: string } | null = null
async function readCatalog(): Promise<CatalogSkill[]> {
  if (catalogCache && Date.now() - catalogCache.at < 5 * 60 * 1000) return catalogCache.skills
  try {
    const { resolveCommit, readFileAt, CATALOG_PATH } = await import("@/lib/skills/source")
    const commit = await resolveCommit("main")
    const skills = catalogSkills(await readFileAt(commit, CATALOG_PATH))
    catalogCache = { at: Date.now(), skills, commit }
    return skills
  } catch (error) {
    console.error("[connector-434] catalog unreadable; no skills granted:", error instanceof Error ? error.message : error)
    return []
  }
}

/** The founder's pins (`agent_skills/<name>`) of the named skills. */
async function readPins(names: string[]) {
  const { readPin } = await import("@/lib/agent/intake-server")
  const pins = await Promise.all(names.map((n) => readPin(n).catch(() => null)))
  return new Map(names.flatMap((n, i) => (pins[i]?.commit && pins[i]?.sha256 ? [[n, pins[i]!] as const] : [])))
}

interface Person {
  caller: Caller434
  work: WorkCaller | null
  servable: CatalogSkill[]
  pins: Awaited<ReturnType<typeof readPins>>
}

/** Who is calling, with their skills (roster grants, or every catalog skill for the owner) and their task identity. */
async function personOf(base: Caller434): Promise<Person> {
  const [roster, catalog] = await Promise.all([readRosterEntry(base.email), readCatalog()])
  const owner = isConnectorOwner(base.email)
  const skills = permittedSkills(roster?.record ?? null, catalog.map((c) => c.name), owner)
  const founder = founderEmails().includes(base.email.toLowerCase())
  const name = typeof roster?.record.name === "string" ? roster.record.name.trim() : ""
  const memberOk = !!roster?.id && /^[A-Za-z0-9_-]{1,64}$/.test(roster.id)
  const actor = founder ? "founder" : memberOk ? `member:${roster!.id}` : null
  const candidates = catalog.filter((c) => skills.includes(c.name))
  const pins = await readPins(candidates.filter((c) => owner || c.examStatus === "passed").map((c) => c.name))
  return {
    caller: { ...base, skills, ...(owner ? { owner: true } : {}) },
    work: actor && name ? { actor, assignee: name, email: base.email.toLowerCase(), admin: CLOSE_ANY_ROLES.includes(base.role) } : null,
    servable: servableSkills(candidates, new Set(pins.keys()), owner),
    pins,
  }
}

/**
 * An owner read (Polí slice 3): the Ask panel's readers, as the owner sees the admin. The session is the connector's
 * verified sign-in (Auth0 token, allow-listed subject, the admin gate), so the founder guard sees a verified address.
 * Logged by tool only, never what was read.
 */
async function ownerRead(tool: string, p: Person, fn: (data: import("@/lib/ask/run").AskData) => Promise<unknown>) {
  if (!p.caller.owner) {
    log(tool, p.caller, { refused: "not-owner" })
    return text({ error: "Only the owner can read the CRM through the connector." }, true)
  }
  try {
    const [{ liveAskData }, { viewerOf }] = await Promise.all([import("@/lib/ask/server"), import("@/lib/core-model/route-helpers")])
    const session = { email: p.caller.email, name: "", role: p.caller.role as never, authProvider: "google" as never, emailVerified: true }
    const out = await fn(liveAskData(session, await viewerOf(session)))
    log(tool, p.caller)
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
    const commit = pin?.commit ?? catalogCache?.commit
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

/** A working tool's call: refused plainly, logged by tool and code only. */
async function work<T>(tool: string, p: Person, fn: (w: WorkCaller) => Promise<T>, logged: (r: T) => Record<string, unknown> = () => ({})) {
  if (!p.work) {
    log(tool, p.caller, { refused: "no-roster-identity" })
    return text({ error: "Your roster record has no name or id, so nothing can be assigned to you. Ask the founder." }, true)
  }
  try {
    const result = await fn(p.work)
    log(tool, p.caller, logged(result))
    return text(result)
  } catch (error) {
    if (error instanceof WorkRefused) {
      log(tool, p.caller, { refused: error.code })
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
  const commit = pin?.commit ?? catalogCache?.commit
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
const annotations = (t: Tool434) => ({ readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false })

/** One MCP server for one caller, holding only that caller's tools. */
function serverFor(p: Person) {
  const published = publishedVersionOnce()
  return createMcpHandler((server) => {
    for (const tool of connectorToolsFor(p.caller, p.servable)) {
      const meta = { title: tool.title, description: tool.description, annotations: annotations(tool) }
      if (tool.name === CONTEXT_TOOL.name) {
        server.registerTool(tool.name, meta, async () => contextTool(p.caller))
      } else if (tool.name === "my_open_tasks") {
        server.registerTool(tool.name, { ...meta, inputSchema: z.object({ ref: z.string().optional().describe("One task's reference, e.g. TSK-142.") }) },
          async ({ ref }) => work(tool.name, p, async (w) => listMyOpenTasks(await liveWorkDeps(published), w, ref), (r) => ({ count: r.tasks.length, can_send: r.can_send })))
      } else if (tool.name === "create_task") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            title: z.string().describe("What needs doing, at most 140 characters."),
            description: z.string().optional().describe("Context and the hand-off: next owner, due date, what brings it back."),
            due_date: z.string().optional().describe("YYYY-MM-DD."),
            priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
            brand: z.enum(TASK_BRANDS as [string, ...string[]]).optional(),
            skill_version: VERSION_ARG,
            source_key: z.string().optional().describe("The item's own id, e.g. the email thread id, so it is never raised twice."),
          }),
        }, async (args) => work(tool.name, p, async (w) => createConnectorTask(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref })))
      } else if (tool.name === "save_draft") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            ref: z.string().describe("The task's reference, e.g. TSK-142."),
            subject: z.string().optional(),
            body: z.string().describe("The reply, in the person's voice, ending with the footer the skill names."),
            skill_version: VERSION_ARG,
            thread_url: z.string().optional().describe("The Gmail thread's https://mail.google.com/ link, so To do can open it."),
          }),
        }, async (args) => work(tool.name, p, async (w) => saveConnectorDraft(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref })))
      } else if (tool.name === "log_sent_email") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            ref: z.string().describe("The task's reference, e.g. TSK-142."),
            to: z.array(z.string()).describe("The recipients' addresses, as sent."),
            cc: z.array(z.string()).optional(),
            subject: z.string(),
            text: z.string().describe("The full text exactly as sent."),
            sent_at: z.string().describe("When Gmail sent it, as an ISO time."),
            gmail_message_id: z.string().describe("The sent message's id from Gmail."),
            thread_url: z.string().optional().describe("The Gmail thread's https://mail.google.com/ link."),
            skill_version: VERSION_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => logSentEmail(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref, completed: r.completed, repeat: r.repeat, flags: r.flags })))
      } else if (tool.name === "close_task") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            ref: z.string().describe("The task's reference, e.g. TSK-142."),
            note: z.string().describe("Why it is closed, in a sentence, e.g. \"On auto-replenish with the vendor.\""),
            skill_version: VERSION_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => closeConnectorTask(await liveWorkDeps(published), w, args), (r) => ({ ref: r.ref, for_other: r.for_other })))
      } else if (tool.name === "log_email") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            to: z.array(z.string()).describe("The recipients' addresses, as sent. The first is the contact it is logged on."),
            cc: z.array(z.string()).optional(),
            subject: z.string(),
            text: z.string().describe("The full text exactly as sent."),
            sent_at: z.string().describe("When Gmail sent it, as an ISO time."),
            gmail_message_id: z.string().describe("The sent message's id from Gmail."),
            thread_url: z.string().optional().describe("The Gmail thread's https://mail.google.com/ link."),
            skill_version: VERSION_ARG,
          }),
        }, async (args) => work(tool.name, p, async (w) => logEmail(await liveWorkDeps(published), w, args), (r) => ({ repeat: r.repeat, flags: r.flags })))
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
      } else if ("skill" in tool) {
        server.registerTool(tool.name, meta, async () => skillTool(tool as SkillTool434, p))
      } else if (tool.name === "find") {
        server.registerTool(tool.name, {
          ...meta,
          inputSchema: z.object({
            query: z.string().min(1).max(200).describe("Words to look for, or a reference such as TSK-142 or OPP-1045."),
            kinds: z.array(z.enum(["people", "organizations", "opportunities", "tasks"])).optional().describe("Which kinds of record; all when omitted."),
          }),
        }, async ({ query, kinds }) => ownerRead(tool.name, p, async (data) => data.find(query, kinds?.length ? kinds : ["people", "organizations", "opportunities", "tasks"])))
      } else if (tool.name === "finance_snapshot") {
        server.registerTool(tool.name, meta, async () => ownerRead(tool.name, p, async (data) => data.finance!()))
      }
    }
  })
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
    return serverFor(await personOf(caller))(authed)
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

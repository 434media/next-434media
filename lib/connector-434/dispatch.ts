/**
 * The 434 connector's one permission path, shared by its two clients (Polí slice 4; founder, 2026-12-05, "approved"):
 * the MCP route (app/api/434/mcp/route.ts) for assistants, and the Slack route (app/api/slack/events/route.ts) for
 * Polí in Slack. Both build the caller here, from the roster, and both write through lib/connector-434/work-server.ts,
 * whose gate applies Stop all, Chief of Staff off, the hourly limit and the ledger to every write whoever calls.
 *
 *  - `personOf` (MCP): a verified token's caller, with their catalog skills, pins and task identity. Moved here from the
 *    MCP route unchanged.
 *  - `slackPersonOf` (Slack): a verified Slack member's caller. The member's address must be in
 *    `CONNECTOR_434_CALLERS` (one allow-list: removing someone there stops them everywhere), then the same roster gate
 *    the MCP sign-in runs (lib/auth.ts authorizeAdminSignIn: active role, not deactivated, one record), then the same
 *    task identity. All before any work.
 *  - `logCall`: the call log, by tool, role, client (`claude`, `chatgpt`, `slack`) and assistant, never what was said.
 */
import { authorizeAdminSignIn } from "../auth"
import { founderEmails } from "../founder-guard"
import { isConnectorOwner, permittedSkills, readRosterEntry } from "./permissions"
import { catalogSkills, servableSkills, type CatalogSkill } from "./skills"
import { CLOSE_ANY_ROLES, SLACK_VIA } from "./work"
import { ASSISTANT_IDS } from "../next-owner"
import type { Caller434 } from "./tools"
import type { WorkCaller } from "./work-server"

/**
 * One line per call: the tool, the caller's role and client, the assistant the call says it is (a known skill id only,
 * so the log never carries text a caller made up), and the result's codes. Never the text.
 */
export function logCall(tool: string, caller: Pick<Caller434, "role" | "client">, extra: Record<string, unknown> = {}, assistant?: unknown) {
  const said = typeof assistant === "string" && (ASSISTANT_IDS as readonly string[]).includes(assistant) ? { assistant } : {}
  console.info("[connector-434] call", JSON.stringify({ tool, role: caller.role, ...(caller.client ? { client: caller.client } : {}), ...said, ...extra }))
}

/** The catalog, read through the read-only GitHub App and kept five minutes; unreadable means no skills (fails closed). */
let catalogCache: { at: number; skills: CatalogSkill[]; commit: string } | null = null
export async function readCatalog(): Promise<CatalogSkill[]> {
  if (catalogCache && Date.now() - catalogCache.at < 5 * 60 * 1000) return catalogCache.skills
  try {
    const { resolveCommit, readFileAt, CATALOG_PATH } = await import("../skills/source")
    const commit = await resolveCommit("main")
    const skills = catalogSkills(await readFileAt(commit, CATALOG_PATH))
    catalogCache = { at: Date.now(), skills, commit }
    return skills
  } catch (error) {
    console.error("[connector-434] catalog unreadable; no skills granted:", error instanceof Error ? error.message : error)
    return []
  }
}

/** The catalog's commit on `main` from the last read, if any. */
export const catalogCommit = (): string | undefined => catalogCache?.commit

/** The founder's pins (`agent_skills/<name>`) of the named skills. */
async function readPins(names: string[]) {
  const { readPin } = await import("../agent/intake-server")
  const pins = await Promise.all(names.map((n) => readPin(n).catch(() => null)))
  return new Map(names.flatMap((n, i) => (pins[i]?.commit && pins[i]?.sha256 ? [[n, pins[i]!] as const] : [])))
}

export interface Person {
  caller: Caller434
  work: WorkCaller | null
  servable: CatalogSkill[]
  pins: Awaited<ReturnType<typeof readPins>>
}

/**
 * A caller's task identity: the ledger actor ("founder" or "member:<roster id>"), their roster name as tasks are
 * assigned, and whether their role closes anyone's task. Null when the roster record has no usable name or id.
 */
export function workCallerOf(email: string, role: string, roster: { id: string; record: { name?: unknown } } | null, env: Record<string, string | undefined> = process.env): WorkCaller | null {
  const founder = founderEmails(env).includes(email.toLowerCase())
  const name = typeof roster?.record.name === "string" ? roster.record.name.trim() : ""
  const memberOk = !!roster?.id && /^[A-Za-z0-9_-]{1,64}$/.test(roster.id)
  const actor = founder ? "founder" : memberOk ? `member:${roster!.id}` : null
  return actor && name ? { actor, assignee: name, email: email.toLowerCase(), admin: CLOSE_ANY_ROLES.includes(role) } : null
}

/** Who is calling, with their skills (roster grants, or every catalog skill for the owner) and their task identity. */
export async function personOf(base: Caller434): Promise<Person> {
  const [roster, catalog] = await Promise.all([readRosterEntry(base.email), readCatalog()])
  const owner = isConnectorOwner(base.email)
  const skills = permittedSkills(roster?.record ?? null, catalog.map((c) => c.name), owner)
  const candidates = catalog.filter((c) => skills.includes(c.name))
  const pins = await readPins(candidates.filter((c) => owner || c.examStatus === "passed").map((c) => c.name))
  return {
    caller: { ...base, skills, ...(owner ? { owner: true } : {}) },
    work: workCallerOf(base.email, base.role, roster),
    servable: servableSkills(candidates, new Set(pins.keys()), owner),
    pins,
  }
}

/** The addresses in `CONNECTOR_434_CALLERS`, with the MCP sign-in's own rules (lib/owned-meta-oauth.ts); [] if unreadable. */
export function connectorCallerEmails(env: Record<string, string | undefined> = process.env): string[] {
  try {
    const raw = JSON.parse(env.CONNECTOR_434_CALLERS || "null")
    if (!Array.isArray(raw) || !raw.length || raw.length > 8) return []
    if (!raw.every((x) => x && typeof x.subject === "string" && x.subject.length > 3 && typeof x.email === "string" && /^[^\s@]+@434media\.com$/i.test(x.email) && Object.keys(x).length === 2)) return []
    return raw.map((x: { email: string }) => x.email.toLowerCase())
  } catch {
    return []
  }
}

export type SlackPerson =
  | { ok: true; work: WorkCaller; role: string; owner: boolean }
  | { ok: false; reason: "not-a-caller" | "roster" | "no-roster-identity" }

export interface SlackPersonDeps {
  callerEmails: () => string[]
  authorize: (email: string) => Promise<{ authorized: true; role: string } | { authorized: false; reason?: string }>
  roster: (email: string) => Promise<{ id: string; record: { name?: unknown } } | null>
  env?: Record<string, string | undefined>
}

/**
 * A verified Slack member's caller, as the connector would see them: on `CONNECTOR_434_CALLERS`, then the roster gate,
 * then a task identity. Their writes carry `via: "slack-command"` (decision D2).
 */
export async function slackPersonOf(email: string, deps: SlackPersonDeps = liveSlackPersonDeps()): Promise<SlackPerson> {
  const e = email.trim().toLowerCase()
  if (!deps.callerEmails().includes(e)) return { ok: false, reason: "not-a-caller" }
  const decision = await deps.authorize(e)
  if (!decision.authorized) return { ok: false, reason: "roster" }
  const work = workCallerOf(e, decision.role, await deps.roster(e), deps.env)
  if (!work) return { ok: false, reason: "no-roster-identity" }
  return { ok: true, work: { ...work, via: SLACK_VIA }, role: decision.role, owner: isConnectorOwner(e, deps.env) }
}

function liveSlackPersonDeps(): SlackPersonDeps {
  return {
    callerEmails: () => connectorCallerEmails(),
    authorize: async (email) => {
      const d = await authorizeAdminSignIn(email, "google")
      return d.authorized ? { authorized: true, role: d.role } : { authorized: false, reason: d.reason }
    },
    roster: (email) => readRosterEntry(email),
  }
}

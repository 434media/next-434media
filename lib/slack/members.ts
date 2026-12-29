/**
 * Who may use Polí in Slack (Polí slice 4; founder, 2026-12-05, decision D3). One variable,
 * `CONNECTOR_434_SLACK_MEMBERS`: `[{"userId":"U…","email":"…@434media.com","commands":["tasks","note"]}]`.
 *
 * Fails closed: anything malformed (not a list, more than eight, an unknown key or command, a repeated user or address,
 * an address outside 434media.com) reads as no members at all. A member holds the commands their entry names and no
 * other, so `new` and `done` are off for a teammate until the founder adds them to that teammate's entry (TSK-40). Theirs
 * reach only their own tasks: lib/connector-434/work.ts `Closer.ownOnly`. `help` needs no grant. Membership is not
 * enough on its own: the address must also be in `CONNECTOR_434_CALLERS`, and the roster gate applies
 * (lib/connector-434/dispatch.ts slackPersonOf).
 *
 * Pure.
 */
import { founderEmails } from "../founder-guard"

export const SLACK_MEMBERS_VAR = "CONNECTOR_434_SLACK_MEMBERS"
export const SLACK_COMMANDS = ["tasks", "new", "note", "done"] as const
export type SlackCommandName = (typeof SLACK_COMMANDS)[number]
/** What a teammate's entry may name (decision D3; `new` and `done`, for their own tasks: TSK-40). */
export const STAFF_COMMANDS: readonly SlackCommandName[] = ["tasks", "note", "new", "done"]
/** The most anyone may hold while the founder setting names nobody. */
const WITHOUT_FOUNDER: readonly SlackCommandName[] = ["tasks", "note"]

export interface SlackMember {
  userId: string
  email: string
  commands: SlackCommandName[]
}

const USER_ID = /^[UW][A-Z0-9]{2,20}$/
const EMAIL = /^[^\s@]+@434media\.com$/i

export function parseSlackMembers(env: Record<string, string | undefined> = process.env): SlackMember[] {
  try {
    const raw = JSON.parse(env[SLACK_MEMBERS_VAR] || "null")
    if (!Array.isArray(raw) || !raw.length || raw.length > 8) return []
    const founders = founderEmails(env)
    const staffMay = founders.length ? STAFF_COMMANDS : WITHOUT_FOUNDER
    const out: SlackMember[] = []
    for (const x of raw) {
      if (!x || typeof x !== "object" || Object.keys(x).sort().join(",") !== "commands,email,userId") return []
      if (typeof x.userId !== "string" || !USER_ID.test(x.userId) || typeof x.email !== "string" || !EMAIL.test(x.email)) return []
      if (!Array.isArray(x.commands) || !x.commands.length || !x.commands.every((c: unknown) => (SLACK_COMMANDS as readonly string[]).includes(c as string))) return []
      const email = x.email.toLowerCase()
      const commands = [...new Set(x.commands as SlackCommandName[])]
      if (!founders.includes(email) && commands.some((c) => !staffMay.includes(c))) return []
      out.push({ userId: x.userId, email, commands })
    }
    if (new Set(out.map((m) => m.userId)).size !== out.length || new Set(out.map((m) => m.email)).size !== out.length) return []
    return out
  } catch {
    return []
  }
}

export const memberOf = (members: SlackMember[], userId: string): SlackMember | null => members.find((m) => m.userId === userId) ?? null

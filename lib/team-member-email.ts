import { nameKey } from "./next-owner"

/**
 * The address a team member may carry (security log ADM-11). Members are created only on the workspace domain; an
 * edit is held to the same rule, so a PATCH cannot move a member to an outside address. Empty is allowed on create;
 * an edit passes `required`, since clearing the address locks its owner out. Returns the normalized address, or an
 * error message.
 */
export const TEAM_MEMBER_EMAIL_DOMAIN = "434media.com"

export function normalizeTeamMemberEmail(
  email: unknown,
  opts: { required?: boolean } = {},
): { email: string } | { error: string } {
  if (email !== undefined && email !== null && typeof email !== "string") return { error: "Email must be a string" }
  const trimmed = typeof email === "string" ? email.trim().toLowerCase() : ""
  // An edit may not clear the address: the record would no longer match its owner, who could not sign in.
  if (opts.required && !trimmed) return { error: "Email cannot be empty" }
  if (trimmed && !trimmed.endsWith(`@${TEAM_MEMBER_EMAIL_DOMAIN}`)) {
    return { error: `Email must be a @${TEAM_MEMBER_EMAIL_DOMAIN} address` }
  }
  return { email: trimmed }
}

/** A roster person, as far as finding their address by name goes. */
export interface NamedMember {
  name?: unknown
  email?: unknown
}

const textKey = (v: unknown): string => (typeof v === "string" ? nameKey(v) : "")

/**
 * The people a display name can mean: a full name, or a first name, ignoring case and spacing. Two records carrying one
 * address are one person. Pass active people only.
 */
export function membersNamed<T extends NamedMember>(members: readonly T[], name: unknown): T[] {
  const wanted = textKey(name)
  if (!wanted) return []
  const hits = members.filter((m) => {
    const full = textKey(m.name)
    return full === wanted || full.split(" ")[0] === wanted
  })
  return hits.filter((m, i) => !textKey(m.email) || hits.findIndex((o) => textKey(o.email) === textKey(m.email)) === i)
}

/** The address of the one person a name means. Null for no one, for two people, and for someone with no address. */
export function memberEmailByName(members: readonly NamedMember[], name: unknown): string | null {
  const hits = membersNamed(members, name)
  return hits.length === 1 ? textKey(hits[0].email) || null : null
}

/**
 * The reads behind lib/founder-rows.ts: the founder's keys and who is looking. Fails closed: when his address is unset
 * or his roster record cannot be read, this throws, and the caller answers with an error rather than an unfiltered list.
 */
import { founderDecision, founderEmails } from "./founder-guard"
import { FounderRowsUnknown, founderRowKeys, type FounderRowKeys, type TaskViewer } from "./founder-rows"
import type { User } from "./session-cookie"

/** The founder's addresses and the names his roster records carry (`crm_team_members`, active or not). */
export async function readFounderRowKeys(): Promise<FounderRowKeys> {
  const emails = founderEmails()
  if (!emails.length) throw new FounderRowsUnknown("The founder setting holds no address, so his rows cannot be told apart.")
  const { getDb } = await import("./firebase-admin")
  let names: string[]
  try {
    const snap = await getDb().collection("crm_team_members").where("email", "in", emails.slice(0, 30)).get()
    names = snap.docs.map((d) => d.data().name).filter((n): n is string => typeof n === "string" && n.trim() !== "")
  } catch (error) {
    throw new FounderRowsUnknown(`The founder's roster record could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  return founderRowKeys(emails, names)
}

/** The founder sees every row; anyone else is read with his keys and their own roster name. */
export async function taskViewerOf(session: User): Promise<TaskViewer> {
  if (founderDecision(session, founderEmails()).allowed) return { founder: true }
  const [{ readRosterEntry }, keys] = await Promise.all([import("./connector-434/permissions"), readFounderRowKeys()])
  const roster = await readRosterEntry(session.email)
  const name = typeof roster?.record.name === "string" && roster.record.name.trim() ? roster.record.name.trim() : null
  return { founder: false, name, keys }
}

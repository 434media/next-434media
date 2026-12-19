import type { OutboundCohort } from "@/lib/sor/types.generated"
import { getIcpBase, type IcpBase } from "@/lib/firestore-icp-base"

/**
 * The ICP context the prospecting translator is prompted with
 * (next-434media#63): the base ICP, plus the outbound cohorts from
 * `icp_cohorts`. The cohorts are the only targeting source; the old
 * lib/prospecting/icp.md and its file and shadow modes are gone.
 *
 * The base ICP is read from Firestore, `icp_base/base` (TSK-130): canonical in
 * 434-context's seed and loaded by sor-sync, like the cohorts, because this
 * repository is public. The file it replaced, lib/prospecting/icp-base.md, is
 * deleted. A read error throws, and so does a missing document: either way the
 * search stops before it reaches Apollo.
 */

export type IcpBaseSource = "firestore"
/** Where the base ICP comes from; tests pass a fake. */
export type IcpBaseReader = () => Promise<IcpBase | null>

export const ICP_BASE_MISSING =
  "icp_base/base is missing: the base ICP is loaded from 434-context's seed (05 System of Record/seed/icp_base.json) by sor-sync"

/** The base ICP and where it came from. Throws on a read error or a missing document (see above). */
export async function readIcpBaseWithSource(read: IcpBaseReader = () => getIcpBase()): Promise<{ text: string; source: IcpBaseSource }> {
  const row = await read()
  if (!row) throw new Error(ICP_BASE_MISSING)
  return { text: row.text, source: "firestore" }
}

/** The base ICP text. */
export async function readIcpBase(read?: IcpBaseReader): Promise<string> {
  return (await readIcpBaseWithSource(read)).text
}

function bullets(items: string[] | undefined): string {
  return (items ?? []).map((i) => `- ${i}`).join("\n")
}

/**
 * The cohorts as prompt context. Targeting fields only: what each cohort is,
 * who it targets and the signals that qualify a target. Proof, narrative and
 * pitch are for drafting, not for building a search, and are left out.
 *
 * So is the revenue floor. It is a qualification gate, and given to the
 * translator it became a search filter (E1, 2026-10-08) even under a rule
 * saying not to. A search filter on revenue comes only from the rep's own
 * words: see revenueFigureStated() in translator.ts.
 */
export function renderCohorts(cohorts: OutboundCohort[]): string {
  const blocks = cohorts.map((c) => {
    const parts = [`### Cohort ${c.letter} — ${c.name}`, "", `**Objective.** ${c.objective}`, "", "**Target profile:**", bullets(c.target_profile)]
    if (c.target_profile_notes) parts.push("", c.target_profile_notes)
    parts.push("", "**Qualification signals:**", bullets(c.qualification_signals))
    if (c.qualification_signal_notes) parts.push("", c.qualification_signal_notes)
    return parts.join("\n")
  })
  return [
    "## Outbound cohorts (canonical — the system of record's icp_cohorts)",
    "",
    "434 pursues these five outbound cohorts. When a query names or implies one, build the search from that cohort's target profile and qualification signals.",
    "",
    blocks.join("\n\n"),
  ].join("\n")
}

/** The full ICP context, the base ICP then the cohorts, and where the base came from. */
export async function icpContext(cohorts: OutboundCohort[], read?: IcpBaseReader): Promise<{ context: string; source: IcpBaseSource }> {
  const base = await readIcpBaseWithSource(read)
  return { context: `${base.text}\n\n---\n\n${renderCohorts(cohorts)}\n`, source: base.source }
}

/** The full ICP context: the base ICP, then the cohorts. */
export async function cohortsContext(cohorts: OutboundCohort[], read?: IcpBaseReader): Promise<string> {
  return (await icpContext(cohorts, read)).context
}

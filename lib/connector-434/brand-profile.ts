/**
 * read_brand_profile: a brand's published profile, read only, for the brand-content-production skill on the 434
 * connector (founder, 2026-12-04: "yes, approve both builds"; 434-context build sequence, "Brand content production:
 * each brand's content rules in one home"). The skill's first step is to open the brand's published profile and state
 * its version; this tool is how an assistant on the connector does that.
 *
 * - Offered only alongside the skill's own tool (tools.ts connectorToolsFor), so only to whoever the connector serves
 *   that skill to: today the owner alone, until the skill passes an exam and the founder pins it (skills.ts).
 * - The current published version only, by brand id. No draft, no earlier version, no versions list, and no write.
 * - Read from the database on every call (lib/firestore-brand-profiles.ts, no cache) and validated again, as the engine
 *   does: a profile that fails validation is not returned, because the engine would not run it either.
 * - A client brand's profile is returned to the owner only, so a later grant of the skill to someone else never
 *   reaches a client's rules by default.
 * - Returned without the seeds (they are never in a profile), the worked examples or who published it. The brand book
 *   (`visual`, generated from the brand's visual standard) comes only when asked for with `include_look`.
 *
 * Pure: the route reads the document and passes it in.
 */
import type { Tool434 } from "./tools"
import { profileProblems } from "../content-pipeline/profile"
import { BRAND_ID, type BrandProfileDoc } from "../content-pipeline/profile-store"
import { brandBookStatus } from "../content-pipeline/brand-book-check"

/** The skill whose tool brings this one. */
export const BRAND_PROFILE_SKILL = "brand-content-production"
export const READ_BRAND_PROFILE = "read_brand_profile"

export const BRAND_PROFILE_TOOL: Tool434 = {
  name: READ_BRAND_PROFILE,
  title: "Read a brand's published profile",
  description:
    "Read only. A brand's current published profile, by its brand id (e.g. milcity): its version id, profile and rules " +
    "versions, when it was published, and the rules the content engine runs: editorial, headline rules, series with their " +
    "fields, limits, allowed values and Canva template ids, request kinds, research, photos and posts. Give include_look: " +
    "true to add the brand book generated from the brand's visual standard. No drafts, no earlier versions, no writes.",
  readOnly: true,
  class: "read",
}

export type BrandProfileRead =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; code: "bad-id" | "not-published" | "invalid" | "client-brand"; message: string }

type Doc = Pick<BrandProfileDoc, "brand_type" | "published">

/** What the tool returns for one brand, or why it returns nothing. */
export function brandProfileRead(id: string, doc: Doc | null, opts: { owner: boolean; includeLook?: boolean }): BrandProfileRead {
  if (!BRAND_ID.test(id)) return { ok: false, code: "bad-id", message: "A brand id is lowercase letters, digits and hyphens, e.g. milcity." }
  const pub = doc?.published
  if (!pub) return { ok: false, code: "not-published", message: `No published brand profile for ${id}.` }
  if (doc!.brand_type === "client" && !opts.owner) return { ok: false, code: "client-brand", message: "A client brand's profile is read in the admin." }
  const problems = profileProblems(id, { [id]: pub.profile })
  if (problems.length) return { ok: false, code: "invalid", message: `The published ${id} profile fails validation, so the engine will not run it: ${problems.slice(0, 5).join("; ")}` }

  const { visual, ...rules } = pub.profile as unknown as Record<string, unknown>
  const payload: Record<string, unknown> = {
    brand_id: id,
    brand_type: doc!.brand_type,
    version_id: pub.version_id,
    profile_version: (rules as { profileVersion?: unknown }).profileVersion ?? null,
    rules_version: (rules as { rulesVersion?: unknown }).rulesVersion ?? null,
    published_at: pub.published_at,
    profile_sha256: pub.profile_sha256,
    template_map: pub.template_map,
    profile: rules,
  }
  if (opts.includeLook) {
    const book = brandBookStatus(visual)
    payload.look = book.ok ? book.book : { unavailable: book.reason }
  }
  return { ok: true, payload }
}

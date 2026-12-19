/**
 * Writes docs/admin-feature-map.md from lib/admin-feature-map.ts (TSK-86), so people read the same map the tests check.
 *
 *   tsx scripts/admin-feature-map.ts           # prints whether the file is current
 *   tsx scripts/admin-feature-map.ts --write   # rewrites it
 *
 * lib/__tests__/admin-feature-map.test.ts fails when the file is not what this renders.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ADMIN_AREAS, pageRolesOf, type AdminArea } from "../lib/admin-feature-map"

const ROLE_SHORT: Record<string, string> = { crm_super_admin: "S", full_admin: "F", crm_only: "C", intern: "I" }

function rolesText(page: string): string {
  const roles = pageRolesOf(page)
  if (roles === "founder") return "founder"
  if (roles.length === 3) return "all"
  return ["S", ...roles.map((r) => ROLE_SHORT[r])].filter((v, i, a) => a.indexOf(v) === i).join(", ")
}

/** Who opens the area's pages: one answer when every page agrees, else one per page. */
function opens(area: AdminArea): string {
  if (area.pages.length === 0) return "n/a (no page)"
  const texts = area.pages.map(rolesText)
  if (texts.every((t) => t === texts[0])) return texts[0]
  return area.pages.map((p, i) => `${texts[i]} (\`${p}\`)`).join("; ")
}

// Backslashes first, so a `\` already in the text cannot pair with the `\` added before a `|`.
const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")
const code = (items: string[]) => items.map((i) => `\`${i}\``).join(", ") || "none"

export function renderFeatureMap(): string {
  const lines = [
    "# Admin feature map",
    "",
    "Generated from `lib/admin-feature-map.ts` by `tsx scripts/admin-feature-map.ts --write`. Do not edit by hand:",
    "`lib/__tests__/admin-feature-map.test.ts` fails when this file differs from what the script writes.",
    "",
    "Who opens a page comes from `ADMIN_PAGE_ROLES` in `lib/admin-roles.ts`. S is a super admin, F a full admin,",
    "C crm_only and I an intern; a super admin holds every role, \"all\" is every role, and \"founder\" is the founder guard.",
    "Routes are folders under `app/api/admin/`; outside routes are under `app/api/`.",
    "",
    "| Area | Pages | API | Who opens it | Walkthrough |",
    "|---|---|---|---|---|",
  ]
  for (const a of ADMIN_AREAS) {
    const pages = [...a.pages.map((p) => `\`${p}\``), ...a.redirects.map((p) => `\`${p}\` (redirects here)`)].join(", ") || "none"
    const api = [code(a.api), ...(a.publicApi.length ? [`outside: ${code(a.publicApi)}`] : [])].join("; ")
    const walk = "id" in a.journey ? `\`e2e/walkthrough/${a.journey.id}.spec.ts\`` : `not walked: ${a.journey.notWalked}`
    lines.push(`| ${cell(a.label)} | ${pages} | ${api} | ${opens(a)} | ${cell(walk)} |`)
  }
  lines.push("", "## Actions narrower than opening an area, and what people do there", "")
  for (const a of ADMIN_AREAS) {
    lines.push(`### ${a.label}`, "")
    if (a.userTasks.length) lines.push(`What a person does here: ${a.userTasks.join("; ")}.`, "")
    lines.push("| Action | Kind | Decided by |", "|---|---|---|")
    for (const g of a.actions) lines.push(`| ${cell(g.action)} | ${g.kind} | ${cell(g.gate)} |`)
    lines.push("")
  }
  return lines.join("\n")
}

if (require.main === module) {
  const file = join(__dirname, "..", "docs", "admin-feature-map.md")
  const want = renderFeatureMap()
  if (process.argv.includes("--write")) {
    writeFileSync(file, want)
    console.log(`Wrote ${file}`)
  } else {
    let have = ""
    try { have = readFileSync(file, "utf8") } catch {}
    console.log(have === want ? "docs/admin-feature-map.md is current." : "docs/admin-feature-map.md is stale: run with --write.")
    if (have !== want) process.exit(1)
  }
}

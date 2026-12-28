import { appendFileSync, existsSync, readFileSync } from "node:fs"
import type { FullResult, Reporter, TestError } from "@playwright/test/reporter"
import { ADMIN_AREAS } from "../../lib/admin-feature-map"
import { redact, resultsFile } from "./support/env"
import type { Row } from "./support/walk"

/**
 * The walkthrough's role × area table (TSK-86), as a Playwright reporter (playwright.config.ts): when the run ends, even
 * when setup stopped it, it writes the table to the job summary ($GITHUB_STEP_SUMMARY) and to the log. A cell counts an
 * area's checks for one account; the findings list every check that failed. Where a test ran twice (a retry), only its
 * last attempt counts. Rows carry no credential (recordRow redacts).
 */

const COLUMNS = ["super", "full", "crm", "intern", "unrostered"] as const
const LABEL: Record<(typeof COLUMNS)[number], string> = {
  super: "Super admin",
  full: "Full admin",
  crm: "CRM only",
  intern: "Intern",
  unrostered: "Not on roster",
}

function readRows(): Row[] {
  if (!existsSync(resultsFile())) return []
  return readFileSync(resultsFile(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row)
}

/** Keeps each (area, account)'s last attempt only. */
function lastAttempts(rows: Row[]): Row[] {
  const last = new Map<string, number>()
  for (const r of rows) last.set(`${r.area}|${r.role}`, Math.max(last.get(`${r.area}|${r.role}`) ?? 0, r.attempt))
  return rows.filter((r) => r.attempt === last.get(`${r.area}|${r.role}`))
}

// Backslashes first, so a `\` in an error message cannot pair with the `\` added before a `|` and end the cell.
export const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ")

export function renderSummary(all: Row[], heading = "Staging walkthrough", stoppedBy?: string): string {
  const rows = lastAttempts(all)
  const out = [`## ${heading}`, ""]
  if (!rows.length) {
    out.push(`No results: the run stopped before any journey${stoppedBy ? `: ${cell(stoppedBy)}` : " (see the job log)"}.`)
    out.push("", "No page was checked. The cause can be staging itself rather than this change: re-run the walk before looking for a fault in the code.")
    return out.join("\n") + "\n"
  }
  const failed = rows.filter((r) => r.outcome === "fail")
  const passed = rows.filter((r) => r.outcome === "pass").length
  out.push(`${passed} of ${passed + failed.length} checks passed${failed.length ? `; ${failed.length} failed` : ""}.`, "")
  out.push(`| Area | ${COLUMNS.map((c) => LABEL[c]).join(" | ")} |`, `|---|${COLUMNS.map(() => "---").join("|")}|`)
  for (const area of ADMIN_AREAS) {
    const mine = rows.filter((r) => r.area === area.id)
    if (!mine.length) continue
    const cells = COLUMNS.map((c) => {
      const these = mine.filter((r) => r.role === c && r.outcome !== "skip")
      if (!these.length) return "–"
      const bad = these.filter((r) => r.outcome === "fail").length
      return bad ? `❌ ${bad} of ${these.length}` : `✅ ${these.length}`
    })
    out.push(`| ${cell(area.label)} | ${cells.join(" | ")} |`)
  }
  if (failed.length) {
    out.push("", "### Findings", "", "| Area | Account | Check | Expected | What happened |", "|---|---|---|---|---|")
    for (const r of failed) out.push(`| ${cell(r.area)} | ${LABEL[r.role]} | ${cell(r.check)} | ${cell(r.expected)} | ${cell(r.detail ?? "")} |`)
  }
  const skipped = rows.filter((r) => r.outcome === "skip")
  if (skipped.length) {
    out.push("", "Skipped:", ...skipped.map((r) => `- ${r.area} · ${LABEL[r.role]} · ${r.check}: ${r.detail ?? ""}`))
  }
  return out.join("\n") + "\n"
}

export default class SummaryReporter implements Reporter {
  private stoppedBy: string | undefined

  onError(error: TestError): void {
    this.stoppedBy ??= redact((error.message ?? String(error.value ?? "an error")).split("\n")[0])
  }

  onEnd(result: FullResult): void {
    const heading = `Staging walkthrough (${result.status})`
    const text = renderSummary(readRows(), heading, this.stoppedBy)
    process.stdout.write("\n" + text)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
  }

  printsToStdio(): boolean {
    return false
  }
}

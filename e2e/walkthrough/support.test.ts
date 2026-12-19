import { strict as assert } from "node:assert"
import { test } from "node:test"
import { missingSettings, previewOrigin, redact } from "./support/env"
import type { Row } from "./support/walk"
import { cell, renderSummary } from "./summary"

/**
 * Offline checks of the walkthrough's own plumbing (TSK-86): it walks only a preview of this project, an error message
 * cannot carry a credential, and the role × area table reads as it should. No browser, no network:
 * `tsx --test e2e/walkthrough/support.test.ts`.
 */

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const before: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) {
    before[k] = process.env[k]
    if (vars[k] === undefined) delete process.env[k]
    else process.env[k] = vars[k]
  }
  try {
    fn()
  } finally {
    for (const k of Object.keys(before)) {
      if (before[k] === undefined) delete process.env[k]
      else process.env[k] = before[k]
    }
  }
}

test("the walkthrough walks only a Vercel preview of this project", () => {
  for (const ok of ["https://next-434media-abc123-434media.vercel.app", "https://next-434media-git-claude-x-434media.vercel.app/"]) {
    withEnv({ WALKTHROUGH_BASE_URL: ok }, () => assert.equal(previewOrigin(), ok.replace(/\/$/, "")))
  }
  for (const bad of ["https://www.434media.com", "https://next-434media.vercel.app", "https://next-434media-434media.vercel.app", "https://next-434media-git-main-434media.vercel.app", "http://next-434media-abc-434media.vercel.app", "https://evil.example/x-434media.vercel.app", "https://other-project-abc-434media.vercel.app", "", undefined]) {
    withEnv({ WALKTHROUGH_BASE_URL: bad }, () => assert.throws(() => previewOrigin(), /must be a Vercel preview/, String(bad)))
  }
})

test("missing settings are named, never shown", () => {
  withEnv({ STAGING_WALK_SUPER_PASSWORD: undefined, STAGING_WALK_FULL_EMAIL: "someone-test-value" }, () => {
    const missing = missingSettings()
    assert.ok(missing.includes("STAGING_WALK_SUPER_PASSWORD"))
    assert.ok(!missing.includes("STAGING_WALK_FULL_EMAIL"))
    assert.ok(!missing.join(" ").includes("someone-test-value"))
  })
})

test("redact replaces every credential the run holds", () => {
  withEnv({ STAGING_WALK_CRM_PASSWORD: "pw-0123456789abcdef", VERCEL_AUTOMATION_BYPASS_SECRET: "bypass-value-123" }, () => {
    const text = redact("fill(pw-0123456789abcdef) with header bypass-value-123")
    assert.equal(text, "fill([redacted]) with header [redacted]")
  })
})

test("the summary shows a role × area table and lists findings from each test's last attempt", () => {
  const rows: Row[] = [
    { area: "todo", role: "super", check: "open /admin/todo", expected: "opens", outcome: "pass", attempt: 0 },
    { area: "todo", role: "crm", check: "open /admin/todo", expected: "opens", outcome: "fail", detail: "answered 500", attempt: 0 },
    { area: "todo", role: "crm", check: "open /admin/todo", expected: "opens", outcome: "pass", attempt: 1 },
    { area: "finance", role: "intern", check: "open /admin/finance", expected: "refused", outcome: "fail", detail: "a | pipe", attempt: 0 },
    { area: "every-page", role: "unrostered", check: "sign in", expected: "not authorized", outcome: "pass", attempt: 0 },
  ]
  const text = renderSummary(rows, "Test")
  assert.match(text, /\| To do \| ✅ 1 \| – \| ✅ 1 \| – \| – \|/)
  assert.match(text, /\| Finance \| – \| – \| – \| ❌ 1 of 1 \| – \|/)
  assert.match(text, /\| On every page \| – \| – \| – \| – \| ✅ 1 \|/)
  assert.match(text, /### Findings/)
  assert.ok(!text.includes("answered 500"), "a retried test's first attempt is not a finding")
  assert.ok(text.includes("a \\| pipe"), "a pipe in a detail cannot break the table")
  assert.match(renderSummary([]), /No results/)
})

test("a table cell escapes backslashes before pipes, and folds line breaks", () => {
  assert.equal(cell("a | b"), "a \\| b")
  assert.equal(cell("C:\\path\\|x"), "C:\\\\path\\\\\\|x", "a backslash cannot pair with the escape before a pipe")
  assert.equal(cell("one\r\ntwo\nthree"), "one two three")
})

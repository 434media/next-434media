/**
 * The security check's To do rows (Security Policy 4.5; security build step 9): Polí never routes them, and To do
 * links one only to a row of the security log.
 * Run: tsx --test lib/__tests__/security-todo.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { SECURITY_SOURCE, routeTask, securityFields, type PoliTaskView } from "../agent/poli"

const NOW = "2026-11-30T12:00:00.000Z"
const LINK = "https://github.com/434media/434-context/blob/f7bf6ee5fd985f89584c6ac3d3bd20230454a36a/05%20Run%20Logs/security/434_Security_Log.md#L5750"

test("Polí never routes a security row, even unowned, past due or idle", () => {
  const t: PoliTaskView = { id: "security-SP-27", title: "Overdue high security finding SP-27", source: SECURITY_SOURCE, status: "not_started", due_date: "2026-11-01", created_at: "2026-10-01T00:00:00.000Z" }
  assert.equal(routeTask(t, NOW), null)
  assert.equal(routeTask({ ...t, assigned_to: "" }, NOW), null)
  // The same task from any other source is routed.
  assert.notEqual(routeTask({ ...t, source: "manual" }, NOW), null)
})

test("a security row links only to the security log", () => {
  assert.deepEqual(securityFields({ finding: "SP-27", severity: "high", due: "2026-11-27", link: LINK, overdue: true }), { finding: "SP-27", severity: "high", due: "2026-11-27", link: LINK, overdue: true })
  // Not yet due (raised on day one), or the flag missing: not overdue.
  assert.equal(securityFields({ finding: "DC-1", severity: "high", due: "2026-12-07", link: LINK, overdue: false })?.overdue, false)
  assert.equal(securityFields({ finding: "DC-1", severity: "high", due: "2026-12-07", link: LINK })?.overdue, false)
  assert.equal(securityFields({ finding: "SP-27", severity: "high", due: "x", link: "https://example.com/phish" }), null)
  assert.equal(securityFields({ finding: "SP-27", severity: "high", due: "x", link: LINK.replace("434-context", "other") }), null)
  assert.equal(securityFields({ finding: "SP-27", severity: "urgent", due: "x", link: LINK }), null)
  assert.equal(securityFields({ finding: "", severity: "high", due: "x", link: LINK }), null)
  assert.equal(securityFields(null), null)
  assert.equal(securityFields("x"), null)
})

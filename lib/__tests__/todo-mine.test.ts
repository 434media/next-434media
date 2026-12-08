/**
 * Mine on To do (founder, 2026-12-08: "Approve"; To do = one work area): every open task assigned to the viewer,
 * whoever opened it, each once, and never a second time beside a Polí, security or saved-draft row.
 * Run: tsx --test lib/__tests__/todo-mine.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { assignedTaskRows, mineTaskRows } from "../core-model/waiting"

const TODAY = "2026-12-08"
const POLI = { name: "Polí Example", email: "poli@example.test" }
const doc = (id: string, data: Record<string, unknown>, createdAt: string | null = "2026-12-01T10:00:00.000Z") => ({ id, data, createdAt })

test("a connector-opened task assigned to the viewer is Mine (the TSK-57 / TSK-62 gap)", () => {
  const rows = assignedTaskRows([doc("t57", { ref: "TSK-57", title: "Reply to the vendor", assigned_to: "Polí Example", source: "connector", status: "to_do" })], POLI, new Set(), TODAY)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ref, "TSK-57")
  assert.equal(rows[0].source, "connector")
})

test("any source counts: session, person, Polí; the match ignores case and outer spaces; the email matches too", () => {
  const rows = assignedTaskRows(
    [
      doc("a", { title: "A", assigned_to: "  polí example ", source: "session", status: "not_started" }),
      doc("b", { title: "B", assigned_to: "Polí Example", status: "in_progress" }),
      doc("c", { title: "C", assigned_to: "POLI@example.test", source: "poli", status: "to_do" }),
    ],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(rows.map((r) => r.id).sort(), ["a", "b", "c"])
})

test("someone else's task, a completed one and a deferred one are not Mine", () => {
  const rows = assignedTaskRows(
    [
      doc("x", { title: "X", assigned_to: "Someone Else", status: "to_do" }),
      doc("y", { title: "Y", assigned_to: "Polí Example", status: "completed" }),
      doc("z", { title: "Z", assigned_to: "Polí Example", status: "deferred" }),
    ],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(rows, [])
})

test("a viewer with no name and no email sees no task, not every unassigned one", () => {
  assert.deepEqual(assignedTaskRows([doc("u", { title: "U", assigned_to: "", status: "to_do" })], {}, new Set(), TODAY), [])
})

test("each task once, even when read twice", () => {
  const d = doc("t1", { title: "T", assigned_to: "Polí Example", status: "to_do" })
  assert.equal(assignedTaskRows([d, d], POLI, new Set(), TODAY).length, 1)
})

test("a task already shown as a Polí, security or saved-draft row is left out (one row, never two)", () => {
  const assigned = assignedTaskRows(
    [doc("p1", { title: "Who owns this?", assigned_to: "Polí Example", source: "poli", status: "to_do" }), doc("t2", { title: "T2", assigned_to: "Polí Example", status: "to_do" })],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(mineTaskRows(assigned, [{ id: "p1" }]).map((r) => r.id), ["t2"])
  assert.deepEqual(assignedTaskRows([doc("p1", { title: "P", assigned_to: "Polí Example", status: "to_do" })], POLI, new Set(["p1"]), TODAY), [])
})

test("overdue first, then by due date, then no due date oldest first; overdue is marked", () => {
  const rows = assignedTaskRows(
    [
      doc("none-new", { title: "n2", assigned_to: "Polí Example", status: "to_do" }, "2026-12-05T00:00:00.000Z"),
      doc("later", { title: "l", assigned_to: "Polí Example", status: "to_do", due_date: "2026-12-20" }),
      doc("none-old", { title: "n1", assigned_to: "Polí Example", status: "to_do" }, "2026-11-01T00:00:00.000Z"),
      doc("late", { title: "o", assigned_to: "Polí Example", status: "to_do", due_date: "2026-12-01T00:00:00.000Z" }),
      doc("today", { title: "t", assigned_to: "Polí Example", status: "to_do", due_date: "2026-12-08" }),
    ],
    POLI,
    new Set(),
    TODAY,
  )
  assert.deepEqual(rows.map((r) => r.id), ["late", "today", "later", "none-old", "none-new"])
  assert.deepEqual(rows.map((r) => r.overdue), [true, false, false, false, false])
  assert.equal(rows[0].dueDate, "2026-12-01")
})

test("the detail is the description's first non-empty line, capped", () => {
  const [row] = assignedTaskRows([doc("d", { title: "D", assigned_to: "Polí Example", status: "to_do", description: "\n  First line \nsecond" })], POLI, new Set(), TODAY)
  assert.equal(row.detail, "First line")
  const [long] = assignedTaskRows([doc("e", { title: "E", assigned_to: "Polí Example", status: "to_do", description: "x".repeat(500) })], POLI, new Set(), TODAY)
  assert.equal(long.detail.length, 200)
})

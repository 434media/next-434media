/**
 * Offline. The unified-tasks migration flag fails closed (data model review N2; founder's "Approve", 2026-12-14): a read
 * that fails throws, so no task read or write is rerouted to a legacy collection nobody reads. Production's flag was
 * read once on 2026-12-14 and holds `completed: true` (2026-04-30); these tests use invented snapshots.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { TaskMigrationFlagUnreadable, readTaskMigrationFlag, type FlagSnapshot } from "../task-migration-flag"

const snap = (exists: boolean, data?: Record<string, unknown>): FlagSnapshot => ({ exists, data: () => data })

test("the flag set: true", async () => {
  assert.equal(await readTaskMigrationFlag(async () => snap(true, { completed: true, completedAt: "2026-04-30T22:48:08.710Z" })), true)
})

test("the flag not set: false, for a missing document, completed false, or anything but the boolean true", async () => {
  assert.equal(await readTaskMigrationFlag(async () => snap(false)), false)
  assert.equal(await readTaskMigrationFlag(async () => snap(true, { completed: false })), false)
  assert.equal(await readTaskMigrationFlag(async () => snap(true, { completed: "true" })), false)
  assert.equal(await readTaskMigrationFlag(async () => snap(true, undefined)), false)
})

test("a failed read throws, never answers false: the caller's read or write stops instead of being rerouted", async () => {
  await assert.rejects(readTaskMigrationFlag(async () => { throw new Error("14 UNAVAILABLE") }), (e: unknown) => e instanceof TaskMigrationFlagUnreadable && /14 UNAVAILABLE/.test(e.message))
  // A read that throws before it starts (no database handle) is the same failure.
  await assert.rejects(readTaskMigrationFlag(() => { throw new Error("no app") }), TaskMigrationFlagUnreadable)
})

test("isTaskMigrationCompleted reads through it, rethrows a failure, and caches only a value it read", () => {
  const src = readFileSync("lib/firestore-crm.ts", "utf8")
  const fn = src.slice(src.indexOf("export async function isTaskMigrationCompleted"), src.indexOf("export function invalidateTaskMigrationFlag"))
  assert.match(fn, /readTaskMigrationFlag\(/)
  assert.match(fn, /throw error/)
  assert.doesNotMatch(fn, /return false/)
  assert.ok(fn.indexOf("setCache(") > fn.indexOf("readTaskMigrationFlag("), "the cache is set after the read succeeds")
})

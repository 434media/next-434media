/**
 * Offline. The admin task route's rules (PUT /api/admin/crm/tasks; To do hand-off fix, plan 2a): a drawer comment never
 * erases a note, only a comment's author edits or deletes it, system-owned fields are refused, and a save that
 * completes or reopens keeps its other fields. Pure functions and injected deps; no Firestore.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { TASK_OWNER_FIELDS, TASK_SYSTEM_FIELDS } from "../admin-roles"
import {
  firstComments,
  COMMENT_MAX,
  SaveStepFailed,
  TaskPutRefused,
  applyCommentOp,
  checkTaskPut,
  cleanMentions,
  planFieldSave,
  runFieldSave,
  taskForViewer,
  type CommentOp,
  type SaveDeps,
} from "../task-comments"
import { NextOwnerRefused, checkNextOwnerInput, nextOwnerForViewer, nextOwnerLabel } from "../next-owner"
import type { TaskComment } from "../../types/crm-types"

const MARCOS = { name: "Marcos Resendez", email: "marcos@example.test" }
const AUDREY = { name: "Audrey", email: "audrey@example.test" }
const T0 = "2026-12-14T18:00:00.000Z"
const T1 = "2026-12-14T18:05:00.000Z"

const comment = (id: string, by: { name: string; email: string }, content: string): TaskComment => ({
  id, content, author_name: by.name, author_email: by.email, created_at: T0, mentions: [],
})

/** A stored task's comments and a drawer that loaded them, with the route's path: the body check, then the op on the store. */
function scene() {
  const store = { comments: [comment("c1", MARCOS, "First"), comment("c2", AUDREY, "Audrey's")] as TaskComment[] }
  const drawerLoaded = structuredClone(store.comments)
  /** An assistant's note, written by another path (add_task_note) after the drawer opened. */
  const assistantNote = () => store.comments.push(comment("note-1", MARCOS, "Held by the coordinator. Next owner: Coordinator."))
  /** The route: check the body, then apply the op to what is stored now, as the transaction does. */
  const put = (body: unknown, who = MARCOS) => {
    const p = checkTaskPut(body)
    assert.equal(p.kind, "comment")
    if (p.kind !== "comment") throw new Error("unreachable")
    const out = applyCommentOp(store.comments, p.op, who, { now: T1, newId: () => "new-1" })
    store.comments = out.comments
    return out
  }
  return { store, drawerLoaded, assistantNote, put }
}

const refusal = (fn: () => unknown, status: number, match: RegExp) =>
  assert.throws(fn, (e: unknown) => e instanceof TaskPutRefused && e.status === status && match.test(e.message))

// ── A drawer comment never erases a note ─────────────────────────────────────────────────────────────────────────

test("a note lands between the drawer's load and its comment add: both survive", () => {
  const s = scene()
  s.assistantNote()
  const out = s.put({ id: "t1", comment: { add: { content: "  My comment  ", mentions: ["Audrey@Example.test"] } } })
  assert.deepEqual(s.store.comments.map((c) => c.id), ["c1", "c2", "note-1", "new-1"])
  assert.equal(s.drawerLoaded.length, 2, "the drawer's copy never reached the store")
  assert.deepEqual(out.comment, {
    id: "new-1", content: "My comment", author_name: MARCOS.name, author_email: MARCOS.email, created_at: T1, mentions: ["audrey@example.test"],
  })
})

test("a note lands between the drawer's load and its comment edit: both survive", () => {
  const s = scene()
  s.assistantNote()
  const out = s.put({ id: "t1", comment: { edit: { comment_id: "c1", content: "First, fixed" } } })
  assert.deepEqual(s.store.comments.map((c) => c.id), ["c1", "c2", "note-1"])
  assert.equal(s.store.comments[0].content, "First, fixed")
  assert.equal(s.store.comments[0].updated_at, T1)
  assert.equal(s.store.comments[0].created_at, T0, "an edit keeps the comment's own fields")
  assert.equal(out.comment?.content, "First, fixed")
  assert.equal(s.store.comments[2].content, "Held by the coordinator. Next owner: Coordinator.")
})

test("a note lands between the drawer's load and its comment delete: the note survives", () => {
  const s = scene()
  s.assistantNote()
  const out = s.put({ id: "t1", comment: { delete: { comment_id: "c1" } } })
  assert.deepEqual(s.store.comments.map((c) => c.id), ["c2", "note-1"])
  assert.equal(out.comment, undefined)
})

test("editing or deleting someone else's comment is refused, and nothing changes", () => {
  const s = scene()
  const before = structuredClone(s.store.comments)
  refusal(() => s.put({ id: "t1", comment: { edit: { comment_id: "c2", content: "Not mine" } } }), 403, /only your own/)
  refusal(() => s.put({ id: "t1", comment: { delete: { comment_id: "c2" } } }), 403, /only your own/)
  assert.deepEqual(s.store.comments, before)
  // The author matches by address, ignoring case.
  s.put({ id: "t1", comment: { edit: { comment_id: "c2", content: "Mine after all" } } }, { name: "A", email: "AUDREY@example.test" })
  assert.equal(s.store.comments[1].content, "Mine after all")
  // A comment with no author address is nobody's to edit.
  const orphan = [{ id: "x", content: "old", author_name: "?", created_at: T0 }]
  refusal(() => applyCommentOp(orphan, { op: "delete", commentId: "x" }, MARCOS, { now: T1, newId: () => "n" }), 403, /only your own/)
})

test("an edit or delete of a comment that is not there is a 404", () => {
  const s = scene()
  refusal(() => s.put({ id: "t1", comment: { edit: { comment_id: "gone", content: "x" } } }), 404, /not on this task/)
  refusal(() => s.put({ id: "t1", comment: { delete: { comment_id: "gone" } } }), 404, /not on this task/)
})

test("a PUT body with a comments array is refused", () => {
  const s = scene()
  s.assistantNote()
  // What the drawer used to send: the array it loaded, plus its new comment, which would have erased the note.
  const stale = [...s.drawerLoaded, comment("new-1", MARCOS, "My comment")]
  refusal(() => checkTaskPut({ id: "t1", comments: stale }), 400, /^comments cannot be saved whole/)
  refusal(() => checkTaskPut({ id: "t1", comments: [] }), 400, /^comments /)
  refusal(() => checkTaskPut({ id: "t1", title: "x", comments: stale }), 400, /^comments /)
})

test("a comment body takes exactly one operation and nothing else", () => {
  refusal(() => checkTaskPut({ id: "t1", comment: {} }), 400, /exactly one operation/)
  refusal(() => checkTaskPut({ id: "t1", comment: { add: { content: "a" }, delete: { comment_id: "c1" } } }), 400, /exactly one operation/)
  refusal(() => checkTaskPut({ id: "t1", comment: { replace: { content: "a" } } }), 400, /exactly one operation/)
  refusal(() => checkTaskPut({ id: "t1", comment: [] }), 400, /exactly one operation/)
  refusal(() => checkTaskPut({ id: "t1", comment: { add: { content: "a" } }, status: "completed" }), 400, /^status cannot be sent with a comment/)
  refusal(() => checkTaskPut({ id: "t1", comment: { add: { content: "a" } }, comments: [] }), 400, /^comments cannot be sent with a comment/)
  // The caller never sets the author or the time.
  refusal(() => checkTaskPut({ id: "t1", comment: { add: { content: "a", author_email: "x@y.test" } } }), 400, /^comment\.add\.author_email/)
  refusal(() => checkTaskPut({ id: "t1", comment: { edit: { comment_id: "c1", content: "a", updated_at: T0 } } }), 400, /^comment\.edit\.updated_at/)
  refusal(() => checkTaskPut({ id: "t1", comment: { delete: { comment_id: "c1", content: "a" } } }), 400, /^comment\.delete\.content/)
  refusal(() => checkTaskPut({ comment: { add: { content: "a" } } }), 400, /Task ID is required/)
})

test("a comment's text is trimmed and 1 to 5,000 characters; mentions keep only addresses", () => {
  refusal(() => checkTaskPut({ id: "t1", comment: { add: { content: "   " } } }), 400, /comment\.add\.content/)
  refusal(() => checkTaskPut({ id: "t1", comment: { add: { content: 5 } } }), 400, /comment\.add\.content/)
  refusal(() => checkTaskPut({ id: "t1", comment: { add: { content: "x".repeat(COMMENT_MAX + 1) } } }), 400, /at most 5,000/)
  const ok = checkTaskPut({ id: "t1", comment: { add: { content: "x".repeat(COMMENT_MAX) } } })
  assert.equal(ok.kind === "comment" && ok.op.op === "add" && ok.op.content.length, COMMENT_MAX)
  refusal(() => checkTaskPut({ id: "t1", comment: { edit: { comment_id: "", content: "a" } } }), 400, /comment_id/)
  assert.deepEqual(cleanMentions(["a@b.test", "A@B.test", "not an address", 7, "<x@y.test>", " c@d.test "]), ["a@b.test", "c@d.test"])
  assert.deepEqual(cleanMentions(undefined), [])
  refusal(() => cleanMentions("a@b.test"), 400, /mentions must be a list/)
})

test("an added comment is built by the server: its id, the session's name, address and picture, the time", () => {
  const op: CommentOp = { op: "add", content: "Hi", mentions: [] }
  const { comments, comment: c } = applyCommentOp(undefined, op, { ...AUDREY, avatar: "https://example.test/a.png" }, { now: T1, newId: () => "u-1" })
  assert.deepEqual(comments, [c])
  assert.deepEqual(c, { id: "u-1", content: "Hi", author_name: "Audrey", author_email: AUDREY.email, author_avatar: "https://example.test/a.png", created_at: T1, mentions: [] })
  // No picture: no author_avatar key at all (Firestore refuses undefined).
  assert.equal("author_avatar" in applyCommentOp([], op, AUDREY, { now: T1, newId: () => "u-2" }).comment!, false)
})

// ── System-owned fields ──────────────────────────────────────────────────────────────────────────────────────────

test("each system-owned field is refused on PUT, source first, naming the key", () => {
  assert.equal(TASK_SYSTEM_FIELDS[0], "source")
  refusal(() => checkTaskPut({ id: "t1", source: "manual" }), 400, /^source is set by the system/)
  for (const key of ["security", "connector", "closed", "sent", "reply_draft", "created_by", "created_at"]) {
    assert.ok(TASK_SYSTEM_FIELDS.includes(key), key)
    refusal(() => checkTaskPut({ id: "t1", title: "x", [key]: "v" }), 400, new RegExp(`^${key} is set by the system`))
  }
  // Polí's own mark, and the skill scout's (Polí's skip keys on scout.proposal).
  refusal(() => checkTaskPut({ id: "t1", poli: { path: "assign" } }), 400, /^poli is set by the system/)
  refusal(() => checkTaskPut({ id: "t1", scout: { proposal: "p1" } }), 400, /^scout is set by the system/)
  for (const key of TASK_SYSTEM_FIELDS) refusal(() => checkTaskPut({ id: "t1", [key]: null }), 400, new RegExp(`^${key} is set by the system`))
  // Several at once: the first in the list is named.
  refusal(() => checkTaskPut({ id: "t1", reply_draft: {}, source: "x" }), 400, /^source /)
  // created_by is still an owner field for the ownership check; it is just never written by a PUT.
  assert.ok(TASK_OWNER_FIELDS.includes("created_by"))
})

test("a field save passes the other fields through and drops the legacy owner", () => {
  const p = checkTaskPut({ id: "t1", owner: "marc", title: "New", due_date: "2026-12-20", next_owner: { kind: "owner" } })
  assert.deepEqual(p, { kind: "fields", id: "t1", updates: { title: "New", due_date: "2026-12-20", next_owner: { kind: "owner" } } })
})

test("next_owner carries no stamp from the caller: set_by, set_at, assistant, client and person_private are refused", () => {
  const rules = { agentIds: ["chief-of-staff"], rosterNames: ["Audrey"] }
  for (const key of ["set_by", "set_at", "assistant", "client", "person_private"]) {
    assert.throws(() => checkNextOwnerInput({ kind: "agent", agent: "build-coordinator", [key]: "x" }, rules), (e: unknown) => e instanceof NextOwnerRefused && e.message.includes(`next_owner.${key}`))
  }
})

// ── What the browser is sent ─────────────────────────────────────────────────────────────────────────────────────

test("a next owner linked to a private Person shows no name or link to a non-founder, and is unchanged for the founder", () => {
  const privateNext = { kind: "person", name: "Jordan Private", person_id: "p_123", person_private: true, set_by: "founder", set_at: T1, client: "admin" }
  const task = { id: "t1", title: "Row", status: "not_started", next_owner: privateNext }
  const staff = taskForViewer(task, false)
  assert.equal(staff.next_owner.name, "Someone outside 434")
  assert.equal("person_id" in staff.next_owner, false)
  assert.equal(staff.title, "Row")
  assert.deepEqual(task.next_owner, privateNext, "the stored task is not changed")
  assert.deepEqual(taskForViewer(task, true), task)
  // A Person anyone may see, an agent, and no next owner all pass as they are; a malformed value is left out.
  const open = { id: "t2", next_owner: { kind: "person", name: "Amie Paxton", person_id: "p_9", set_by: "founder", set_at: T1 } }
  assert.deepEqual(taskForViewer(open, false), open)
  const none = { id: "t3", title: "x" }
  assert.equal(taskForViewer(none, false), none)
  assert.deepEqual(taskForViewer({ id: "t4", next_owner: { kind: "person" } }, false), { id: "t4" })
})

// ── A save that completes or reopens keeps its other fields ──────────────────────────────────────────────────────

/** A task in memory with the store's three writes, as updateUnifiedTask, completeUnifiedTask and uncompleteUnifiedTask do. */
function fakeStore(task: Record<string, unknown>, fail?: "complete" | "reopen") {
  const calls: string[] = []
  const deps: SaveDeps<Record<string, unknown>> = {
    update: async (fields) => { calls.push(`update:${Object.keys(fields).join(",")}`); Object.assign(task, fields); return { ...task } },
    complete: async () => {
      calls.push("complete")
      if (fail === "complete") throw new Error("Firestore unavailable")
      Object.assign(task, { status: "completed", completed_date: T1 }); return { ...task }
    },
    reopen: async (status) => {
      calls.push(`reopen:${status}`)
      if (fail === "reopen") throw new Error("Firestore unavailable")
      Object.assign(task, { status, completed_date: "" }); return { ...task }
    },
  }
  return { task, calls, deps }
}

const AGENT = { kind: "agent", agent: "build-coordinator", set_by: "founder", set_at: T1, client: "admin" }

test("a save with next_owner and status completed keeps both: the fields first, then completing", async () => {
  const s = fakeStore({ status: "not_started", title: "Row" })
  const plan = planFieldSave({ next_owner: AGENT, status: "completed" }, "not_started")
  assert.deepEqual(plan, { fields: { next_owner: AGENT }, step: { kind: "complete" } })
  const out = await runFieldSave(plan, s.deps)
  assert.deepEqual(s.calls, ["update:next_owner", "complete"])
  assert.deepEqual(s.task.next_owner, AGENT)
  assert.equal(s.task.status, "completed")
  assert.equal(out.completed, true)
  assert.deepEqual(out.saved, ["next_owner"])
})

test("a reopen with a due date keeps both: the fields first, then reopening", async () => {
  const s = fakeStore({ status: "completed", completed_date: T0, due_date: "2026-12-01" })
  const plan = planFieldSave({ status: "in_progress", due_date: "2026-12-20" }, "completed")
  assert.deepEqual(plan, { fields: { due_date: "2026-12-20" }, step: { kind: "reopen", status: "in_progress" } })
  const out = await runFieldSave(plan, s.deps)
  assert.deepEqual(s.calls, ["update:due_date", "reopen:in_progress"])
  assert.equal(s.task.due_date, "2026-12-20")
  assert.equal(s.task.status, "in_progress")
  assert.equal(s.task.completed_date, "")
  assert.equal(out.reactivated, true)
})

test("a status step alone writes no empty update; a plain status change is one update", async () => {
  const a = fakeStore({ status: "in_progress" })
  await runFieldSave(planFieldSave({ status: "completed" }, undefined), a.deps)
  assert.deepEqual(a.calls, ["complete"])
  const b = fakeStore({ status: "not_started" })
  const out = await runFieldSave(planFieldSave({ status: "blocked", priority: "high" }, "not_started"), b.deps)
  assert.deepEqual(b.calls, ["update:status,priority"])
  assert.equal(out.completed, undefined)
  assert.equal(out.reactivated, undefined)
})

test("when the status step fails after the fields are written, the failure names what was saved", async () => {
  const s = fakeStore({ status: "not_started" }, "complete")
  const plan = planFieldSave({ next_owner: AGENT, due_date: "2026-12-20", status: "completed" }, "not_started")
  await assert.rejects(runFieldSave(plan, s.deps), (e: unknown) => e instanceof SaveStepFailed && e.step === "complete" && e.saved.join() === "next_owner,due_date")
  assert.deepEqual(s.task.next_owner, AGENT, "the fields were written before the step")
  const r = fakeStore({ status: "completed" }, "reopen")
  await assert.rejects(runFieldSave(planFieldSave({ status: "not_started", priority: "low" }, "completed"), r.deps), (e: unknown) => e instanceof SaveStepFailed && e.step === "reopen" && e.saved.join() === "priority")
})

test("a failed first write is not a step failure: nothing was saved, and the step never runs", async () => {
  const s = fakeStore({ status: "not_started" })
  s.deps.update = async () => { s.calls.push("update"); throw new Error("write failed") }
  await assert.rejects(runFieldSave(planFieldSave({ title: "x", status: "completed" }, "not_started"), s.deps), (e: unknown) => !(e instanceof SaveStepFailed))
  assert.deepEqual(s.calls, ["update"])
})

test("a field save names whole fields: a dotted path into a system field or a next_owner stamp is refused", () => {
  for (const k of ["next_owner.person_private", "next_owner.set_by", "sent.at", "security.severity", "title.x", "__name__"]) {
    assert.throws(() => checkTaskPut({ id: "t1", [k]: "x" }), (e: unknown) => e instanceof TaskPutRefused && e.status === 400 && e.message.includes(k), k)
  }
})

test("a new task's first comments are written as the session's own, whatever author the browser sent", () => {
  let n = 0
  const out = firstComments(
    [{ id: "x", content: " Hello ", author_email: AUDREY.email, author_name: "Audrey", created_at: T0, mentions: ["AUDREY@example.test", "nope"] }, { content: "  " }, "junk"],
    MARCOS,
    { now: T1, newId: () => `c${++n}` },
  )
  assert.equal(out.length, 1)
  assert.equal(out[0].author_email, MARCOS.email)
  assert.equal(out[0].id, "c1")
  assert.equal(out[0].created_at, T1)
  assert.equal(out[0].content, "Hello")
  assert.deepEqual(out[0].mentions, [AUDREY.email])
  assert.deepEqual(firstComments(undefined, MARCOS, { now: T1, newId: () => "c" }), [])
})

test("a stored next_owner leaves the server with only the keys its kind carries", () => {
  // A value merged badly in the past (an agent still carrying a private Person's name) shows as the agent alone.
  const stored = { kind: "agent", agent: "chief-of-staff", name: "Private Name", person_id: "p1", person_private: true, set_by: "founder", set_at: T0 }
  const shown = nextOwnerForViewer(stored, {})
  assert.deepEqual(shown, { kind: "agent", agent: "chief-of-staff", set_by: "founder", set_at: T0 })
  assert.equal(nextOwnerLabel(stored, {}), "Polí")
  assert.equal(nextOwnerForViewer({ kind: "nope", set_by: "founder", set_at: T0 }, {}), undefined)
})


/**
 * The rules of PUT /api/admin/crm/tasks (To do hand-off fix, plan 2a), kept pure so they are tested offline
 * (lib/__tests__/task-comments.test.ts). The route and lib/firestore-crm.ts do the reads and writes.
 *
 *  - A comment changes by one operation (add, edit or delete), applied to the stored comments inside a transaction.
 *    The drawer used to send the whole array it built from the copy it loaded, which erased any note an assistant had
 *    added since. A `comments` array on PUT is refused.
 *  - Only a comment's author edits or deletes it. The drawer hid the buttons; now the server says no.
 *  - A field save never writes a system-owned field (TASK_SYSTEM_FIELDS in lib/admin-roles.ts).
 *  - A field save keeps the To do rule (lib/task-rule.ts): it never defers a task, nor empties its date or owner.
 *  - A save that completes or reopens writes its other fields first, then the status step, and says what it saved
 *    when the step fails. It used to return early and drop every other field.
 */
import type { TaskComment } from "../types/crm-types"
import { TASK_SYSTEM_FIELDS } from "./admin-roles"
import { nextOwnerForViewer, normalizeNextOwner } from "./next-owner"
import { savedTaskProblem } from "./task-rule"

/**
 * A task as this viewer may see it: a next owner linked to a private Person shows "Someone outside 434" and no
 * `person_id` to anyone but the founder (plan 2a). A malformed value is left out (the owner acts), as on every read.
 * Every task the admin task route sends to the browser passes through this.
 */
export function taskForViewer<T extends object>(task: T, founder: boolean): T {
  if (!Object.prototype.hasOwnProperty.call(task, "next_owner")) return task
  const { next_owner: raw, ...rest } = task as T & { next_owner?: unknown }
  const shown = nextOwnerForViewer(normalizeNextOwner(raw), { founder })
  return (shown ? { ...rest, next_owner: shown } : rest) as T
}

/** A comment's longest text, in characters. */
export const COMMENT_MAX = 5000
/** At most this many mentions are kept on one comment. */
export const MENTIONS_MAX = 50

const EMAIL = /^[^\s@,;"'<>]+@[^\s@,;"'<>]+\.[^\s@,;"'<>]+$/
const COMMENT_ID_MAX = 200

/** Refused input, with the status the route answers: 400 unusable, 403 not yours, 404 not there. */
export class TaskPutRefused extends Error {
  readonly status: 400 | 403 | 404
  constructor(message: string, status: 400 | 403 | 404 = 400) {
    super(message)
    this.name = "TaskPutRefused"
    this.status = status
  }
}

export type CommentOp =
  | { op: "add"; content: string; mentions: string[] }
  | { op: "edit"; commentId: string; content: string }
  | { op: "delete"; commentId: string }

export type TaskPut =
  | { kind: "comment"; id: string; op: CommentOp }
  | { kind: "fields"; id: string; updates: Record<string, unknown> }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

function onlyKeys(o: Record<string, unknown>, allowed: string[], where: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw new TaskPutRefused(`${where}.${k} is not accepted; the server sets the author and the time`)
  }
}

function commentText(v: unknown, where: string): string {
  const s = typeof v === "string" ? v.trim() : ""
  if (!s) throw new TaskPutRefused(`${where} must be the comment's text`)
  if (s.length > COMMENT_MAX) throw new TaskPutRefused(`${where} must be at most ${COMMENT_MAX.toLocaleString("en-US")} characters`)
  return s
}

function commentId(v: unknown, where: string): string {
  if (typeof v !== "string" || !v.trim() || v.length > COMMENT_ID_MAX) throw new TaskPutRefused(`${where} must name a comment`)
  return v
}

/** Mentions are kept only as email addresses: lower-cased, once each. Anything else is dropped. */
export function cleanMentions(v: unknown): string[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) throw new TaskPutRefused("comment.add.mentions must be a list of email addresses")
  const out: string[] = []
  for (const m of v) {
    if (typeof m !== "string") continue
    const e = m.trim().toLowerCase()
    if (EMAIL.test(e) && !out.includes(e)) out.push(e)
  }
  return out.slice(0, MENTIONS_MAX)
}

function checkCommentOp(raw: unknown): CommentOp {
  if (!isObject(raw)) throw new TaskPutRefused("comment takes exactly one operation: add, edit or delete")
  const keys = Object.keys(raw)
  if (keys.length !== 1 || !["add", "edit", "delete"].includes(keys[0])) {
    throw new TaskPutRefused("comment takes exactly one operation: add, edit or delete")
  }
  const name = keys[0]
  const body = raw[name]
  if (!isObject(body)) throw new TaskPutRefused(`comment.${name} must be an object`)
  if (name === "add") {
    onlyKeys(body, ["content", "mentions"], "comment.add")
    return { op: "add", content: commentText(body.content, "comment.add.content"), mentions: cleanMentions(body.mentions) }
  }
  if (name === "edit") {
    onlyKeys(body, ["comment_id", "content"], "comment.edit")
    return { op: "edit", commentId: commentId(body.comment_id, "comment.edit.comment_id"), content: commentText(body.content, "comment.edit.content") }
  }
  onlyKeys(body, ["comment_id"], "comment.delete")
  return { op: "delete", commentId: commentId(body.comment_id, "comment.delete.comment_id") }
}

/**
 * A PUT body, checked: one comment operation, or a field save. Throws TaskPutRefused (400) naming the key it refuses.
 * `owner` is a legacy field and is dropped from a field save, as before.
 */
export function checkTaskPut(body: unknown): TaskPut {
  if (!isObject(body) || typeof body.id !== "string" || !body.id.trim()) throw new TaskPutRefused("Task ID is required")
  const id = body.id
  if (Object.prototype.hasOwnProperty.call(body, "comment")) {
    // One change per request, so a comment save can never carry a stale copy of anything else.
    for (const k of Object.keys(body)) {
      if (k !== "id" && k !== "comment") throw new TaskPutRefused(`${k} cannot be sent with a comment operation; send it as its own save`)
    }
    return { kind: "comment", id, op: checkCommentOp(body.comment) }
  }
  if (Object.prototype.hasOwnProperty.call(body, "comments")) {
    throw new TaskPutRefused("comments cannot be saved whole; send one comment operation: comment.add, comment.edit or comment.delete")
  }
  for (const k of Object.keys(body)) {
    // Firestore's update() reads "a.b" as a path into a map, which would reach a system field or a next_owner stamp
    // past every check below. A task save names whole fields only.
    if (k.includes(".") || k.startsWith("__")) throw new TaskPutRefused(`${k} is not a task field; a save names whole fields`)
  }
  for (const k of TASK_SYSTEM_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, k)) throw new TaskPutRefused(`${k} is set by the system, not by a task save`)
  }
  const { id: _id, owner: _owner, ...updates } = body
  void _id
  void _owner // legacy field, ignored
  // The To do rule: no deferral, and a save cannot empty the date, the owner or the status.
  const broken = savedTaskProblem(updates)
  if (broken) throw new TaskPutRefused(broken)
  return { kind: "fields", id, updates }
}

export interface CommentAuthor {
  name: string
  email: string
  avatar?: string
}

const sameEmail = (a: unknown, b: string) =>
  typeof a === "string" && a.trim() !== "" && b.trim() !== "" && a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * One comment operation applied to the comments stored now (not the copy the caller loaded), so every other comment
 * survives, a note added since included. Returns the new array and the added or edited comment. Throws TaskPutRefused:
 * 404 when the comment is not there, 403 when it is someone else's. Other comments are kept exactly as stored.
 */
/**
 * The comments a new task is created with, each written as the session's own: only the text and mentions are taken
 * from the browser, so nobody can create a comment in someone else's name (the author alone edits or deletes it).
 * Entries without text are dropped.
 */
export function firstComments(raw: unknown, author: CommentAuthor, ctx: { now: string; newId: () => string }): TaskComment[] {
  if (!Array.isArray(raw)) return []
  let list: TaskComment[] = []
  for (const c of raw.slice(0, 50)) {
    if (!isObject(c) || typeof c.content !== "string" || !c.content.trim()) continue
    const op: CommentOp = { op: "add", content: commentText(c.content, "comments[].content"), mentions: cleanMentions(Array.isArray(c.mentions) ? c.mentions : undefined) }
    list = applyCommentOp(list, op, author, ctx).comments
  }
  return list
}

export function applyCommentOp(
  stored: unknown,
  op: CommentOp,
  author: CommentAuthor,
  ctx: { now: string; newId: () => string },
): { comments: TaskComment[]; comment?: TaskComment } {
  const list = (Array.isArray(stored) ? stored : []) as TaskComment[]
  if (op.op === "add") {
    const comment: TaskComment = {
      id: ctx.newId(),
      content: op.content,
      author_name: author.name?.trim() || author.email,
      author_email: author.email,
      ...(author.avatar ? { author_avatar: author.avatar } : {}),
      created_at: ctx.now,
      mentions: op.mentions,
    }
    return { comments: [...list, comment], comment }
  }
  const at = list.findIndex((c) => isObject(c) && c.id === op.commentId)
  if (at < 0) throw new TaskPutRefused("That comment is not on this task; it may have been deleted", 404)
  if (!sameEmail(list[at].author_email, author.email)) {
    throw new TaskPutRefused(op.op === "edit" ? "You can edit only your own comments" : "You can delete only your own comments", 403)
  }
  if (op.op === "edit") {
    const comment: TaskComment = { ...list[at], content: op.content, updated_at: ctx.now }
    return { comments: list.map((c, i) => (i === at ? comment : c)), comment }
  }
  return { comments: list.filter((_, i) => i !== at) }
}

/** What a field save writes, in order: its other fields in one update, then completing or reopening the task. */
export interface SavePlan {
  fields: Record<string, unknown>
  step: { kind: "complete" } | { kind: "reopen"; status: string } | null
}

/**
 * The plan for a field save. `status: "completed"` completes; any other status on a completed task reopens; the status
 * step comes after the other fields, so neither is lost. Otherwise the save is one update, status included.
 */
export function planFieldSave(updates: Record<string, unknown>, currentStatus: unknown): SavePlan {
  const { status, ...rest } = updates
  if (status === "completed") return { fields: rest, step: { kind: "complete" } }
  if (typeof status === "string" && currentStatus === "completed") return { fields: rest, step: { kind: "reopen", status } }
  return { fields: updates, step: null }
}

/** The status step failed after the other fields were written: `saved` names them. */
export class SaveStepFailed extends Error {
  readonly saved: string[]
  readonly step: "complete" | "reopen"
  constructor(step: "complete" | "reopen", saved: string[], cause: unknown) {
    super(`The task's ${step === "complete" ? "completion" : "reopening"} failed after its other fields were saved`, { cause })
    this.name = "SaveStepFailed"
    this.step = step
    this.saved = saved
  }
}

export interface SaveDeps<T> {
  update: (fields: Record<string, unknown>) => Promise<T>
  complete: () => Promise<T>
  reopen: (status: string) => Promise<T>
}

/**
 * Runs a plan: the fields first (skipped when there are none), then the step. A failed first write throws as it is
 * (nothing was saved); a failed step throws SaveStepFailed naming what was. The flags keep the route's old answers.
 */
export async function runFieldSave<T>(plan: SavePlan, deps: SaveDeps<T>): Promise<{ task: T; saved: string[]; completed?: true; reactivated?: true }> {
  const keys = Object.keys(plan.fields)
  if (!plan.step) return { task: await deps.update(plan.fields), saved: keys }
  if (keys.length) await deps.update(plan.fields)
  const step = plan.step
  try {
    if (step.kind === "complete") return { task: await deps.complete(), saved: keys, completed: true }
    return { task: await deps.reopen(step.status), saved: keys, reactivated: true }
  } catch (err) {
    throw new SaveStepFailed(step.kind, keys, err)
  }
}

// "Waiting on you" (one work area, founder 2026-11-16): one list per signed-in person over records that already
// exist, never a store of its own. Pure, so it is tested without Firestore.
//
//  - the pending agent drafts (crm_send_approvals), which only the founder reads;
//  - the untriaged inbox arrivals the viewer may see (the Inbox, after the visibility filter).
//
// One row per arrival: an arrival with a pending draft is one "draft" row carrying the arrival, never two rows.

import type { InboxItem } from "@/types/core-model"
import { inboxOf, type CoreView } from "./assemble"
import { nextOwnerLabel, normalizeNextOwner } from "../next-owner"

/** The inbox: untriaged activities with their Person and Organization (fit and grade). */
export function inboxItems(view: CoreView): InboxItem[] {
  const people = new Map(view.people.map((p) => [p.id, p]))
  const orgs = new Map(view.organizations.map((o) => [o.id, o]))
  return inboxOf(view).map((activity) => ({
    activity,
    person: activity.person_id ? people.get(activity.person_id) : undefined,
    organization: activity.organization_id ? orgs.get(activity.organization_id) : undefined,
  }))
}

/** The least of a draft this view needs (lib/agent/review.ts ReviewItem satisfies it). */
export interface WaitingDraft {
  id: string
  status: string
  createdAt: string
  activityId?: string
}

export type WaitingRow<D extends WaitingDraft> =
  | { kind: "draft"; key: string; draft: D; item?: InboxItem }
  | { kind: "arrival"; key: string; item: InboxItem }

/**
 * Pending drafts first, oldest first, each with its arrival when the viewer's inbox holds it; then every other
 * arrival, newest first. `inbox` must already be the viewer's filtered inbox, so a personal arrival reaches only the
 * founder, as in the Inbox.
 */
export function waitingRows<D extends WaitingDraft>(drafts: D[], inbox: InboxItem[]): WaitingRow<D>[] {
  const byActivity = new Map(inbox.map((i) => [i.activity.id, i]))
  const pending = drafts.filter((d) => d.status === "pending").sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const claimed = new Set<string>()
  const rows: WaitingRow<D>[] = []
  for (const d of pending) {
    const item = d.activityId && !claimed.has(d.activityId) ? byActivity.get(d.activityId) : undefined
    if (item) claimed.add(item.activity.id)
    rows.push({ kind: "draft", key: `draft:${d.id}`, draft: d, ...(item ? { item } : {}) })
  }
  const rest = inbox
    .filter((i) => !claimed.has(i.activity.id))
    .sort((a, b) => b.activity.occurred_at.localeCompare(a.activity.occurred_at))
  for (const item of rest) rows.push({ kind: "arrival", key: `arrival:${item.activity.id}`, item })
  return rows
}

/**
 * One open task assigned to the viewer, as Mine on To do shows it (founder, 2026-12-08: "Approve"; To do = one work
 * area). Read from `crm_tasks` by assignee, whoever opened the task: the 434 connector, a session, Polí or a person.
 */
export interface AssignedTaskRow {
  id: string
  ref?: string
  title: string
  /** The description's first non-empty line, at most 200 characters. */
  detail: string
  status: string
  priority?: string
  /** YYYY-MM-DD, as tasks store it. */
  dueDate?: string
  source?: string
  createdAt: string | null
  overdue: boolean
  /**
   * Who acts next, in words ("Coordinator", "Polí", a name), or null when the row's owner does (no pill). Worked out
   * here, on the server, with the viewer's founder flag, so a private Person's name never reaches anyone else.
   */
  nextOwner: string | null
}

const OPEN_TASK = (status: unknown) => status !== "completed" && status !== "deferred"
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined)

/**
 * The viewer's open tasks, from stored `crm_tasks` documents. A task is the viewer's when its `assigned_to` is their
 * roster name or their email, compared without case or outer spaces, as the 434 connector compares it. Each task once;
 * any id in `exclude` (the founder's Polí, security and saved-draft rows, already on To do) is left out, so a row is
 * never shown twice. Overdue first, then by due date, then those with no due date, oldest first. `today` is YYYY-MM-DD.
 * `viewer.founder` decides whether a private Person named as the next owner is shown by name; absent, it is not.
 */
export function assignedTaskRows(
  docs: { id: string; data: Record<string, unknown>; createdAt?: string | null }[],
  who: { name?: string; email?: string },
  exclude: ReadonlySet<string>,
  today: string,
  viewer: { founder?: boolean } = {},
): AssignedTaskRow[] {
  const mine = new Set([who.name, who.email].map((v) => (v ?? "").trim().toLowerCase()).filter(Boolean))
  if (mine.size === 0) return []
  const rows = [...new Map(docs.map((d) => [d.id, d])).values()]
    .filter(({ id, data }) => !exclude.has(id) && OPEN_TASK(data.status) && mine.has(String(data.assigned_to ?? "").trim().toLowerCase()))
    .map(({ id, data, createdAt }): AssignedTaskRow => {
      const due = str(data.due_date)?.slice(0, 10)
      const detail = (str(data.description) ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? ""
      return {
        id,
        ...(str(data.ref) ? { ref: str(data.ref) } : {}),
        title: str(data.title) ?? "Untitled task",
        detail: detail.slice(0, 200),
        status: str(data.status) ?? "not_started",
        ...(str(data.priority) ? { priority: str(data.priority) } : {}),
        ...(due ? { dueDate: due } : {}),
        ...(str(data.source) ? { source: str(data.source) } : {}),
        createdAt: createdAt ?? null,
        overdue: !!due && due < today,
        nextOwner: nextOwnerLabel(normalizeNextOwner(data.next_owner), viewer),
      }
    })
  return rows.sort(
    (a, b) =>
      (a.dueDate ?? "9999-99-99").localeCompare(b.dueDate ?? "9999-99-99") ||
      (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
      a.id.localeCompare(b.id),
  )
}

/** Mine's task rows: the assigned tasks less any already shown as a Polí, security or saved-draft row (one row each). */
export function mineTaskRows<T extends { id: string }>(assigned: T[], shown: { id: string }[]): T[] {
  const ids = new Set(shown.map((s) => s.id))
  return assigned.filter((a) => !ids.has(a.id))
}

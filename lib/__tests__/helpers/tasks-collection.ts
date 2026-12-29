/**
 * An in-memory `crm_tasks` for the open read (lib/agent/poli-server.ts readOpenDocs), with Firestore's rules for the
 * filters it uses: `!=` skips a document whose field is missing or null, and results come ordered by the field an
 * inequality names, then by id. `reads` counts the documents returned, as Firestore bills them.
 */
import type { TasksCollection } from "../../agent/poli-server"

export interface TaskDoc {
  id: string
  data: Record<string, unknown>
}

export function memoryTasks(source: TaskDoc[] | (() => TaskDoc[]), opts: { fail?: boolean } = {}): TasksCollection & { reads: number } {
  const all = () => (typeof source === "function" ? source() : source)
  const field = (d: TaskDoc, path: string) => path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), d.data)
  const byId = (a: TaskDoc, b: TaskDoc) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const give = (docs: TaskDoc[]) => {
    if (opts.fail) throw new Error("unavailable")
    coll.reads += docs.length
    return { docs: docs.map((d) => ({ id: d.id, data: () => d.data })) }
  }
  const count = (docs: () => TaskDoc[]) => ({
    get: async () => {
      if (opts.fail) throw new Error("unavailable")
      const n = docs().length
      return { data: () => ({ count: n }) }
    },
  })
  const coll: TasksCollection & { reads: number } = {
    reads: 0,
    where(path, op, value) {
      const matched = () =>
        all()
          .filter((d) => {
            const v = field(d, path)
            return op === "==" ? v === value : v !== undefined && v !== null && v !== value
          })
          .sort(op === "!=" ? (a, b) => String(field(a, path)).localeCompare(String(field(b, path))) || byId(a, b) : byId)
      return { limit: (n) => ({ get: async () => give(matched().slice(0, n)) }), count: () => count(matched) }
    },
    count: () => count(all),
    get: async () => give([...all()].sort(byId)),
  }
  return coll
}

/** The tasks a MemoryAgentDb holds, as the open read takes them. */
export const tasksIn = (col: Map<string, unknown>) => memoryTasks(() => [...col.entries()].map(([id, data]) => ({ id, data: data as Record<string, unknown> })))

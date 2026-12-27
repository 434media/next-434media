// A small in-memory Firestore, for rehearsing code that calls getDb() directly (the Cleanup batches). It holds only what
// that code uses: documents, subcollections, `==`, `>=`, `in` and `array-contains` queries, orderBy, limit, batches and transactions
// (run one at a time, writes applied together or not at all). Writes are counted, and can be made to fail: one write, as
// a refused call does, or every write from a point on, as when the server stops.

import { FieldValue } from "firebase-admin/firestore"

type Doc = Record<string, unknown>
type Write = { kind: "set" | "merge" | "update" | "create" | "delete"; path: string; data?: Doc }

/** As Firestore: a field written as FieldValue.delete() is gone, not kept as a value. */
const withoutDeleted = (doc: Doc): Doc => Object.fromEntries(Object.entries(doc).filter(([, v]) => !(v instanceof FieldValue && v.isEqual(FieldValue.delete()))))

const at = (doc: Doc, path: string): unknown => path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Doc)[k] : undefined), doc)

export class MemoryFirestore {
  docs = new Map<string, Doc>()
  writes = 0
  /** Fail the write with this number once (counted from 1), as a refused call does. */
  failAt = 0
  /** Fail every write from this number on, as when the server stops. */
  deadFrom = 0
  private seq = 0
  private queue: Promise<unknown> = Promise.resolve()

  /** A second database holding the same documents, for trying one step many times from the same start. */
  copy(): MemoryFirestore {
    const db = new MemoryFirestore()
    db.docs = new Map(this.docs)
    db.seq = this.seq
    return db
  }
  collection(path: string) {
    return new Query(this, path)
  }
  batch() {
    const writes: Write[] = []
    return {
      set: (ref: Ref, data: Doc, o?: { merge?: boolean }) => writes.push({ kind: o?.merge ? "merge" : "set", path: ref.path, data }),
      update: (ref: Ref, data: Doc) => writes.push({ kind: "update", path: ref.path, data }),
      commit: async () => this.commit(writes),
    }
  }
  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const writes: Write[] = []
      const push = (kind: Write["kind"]) => (ref: Ref, data?: Doc) => void writes.push({ kind, path: ref.path, data })
      const out = await fn({
        get: (ref: Ref) => ref.get(),
        getAll: (...refs: Ref[]) => Promise.all(refs.map((r) => r.get())),
        set: (ref: Ref, data: Doc, o?: { merge?: boolean }) => push(o?.merge ? "merge" : "set")(ref, data),
        update: push("update"),
        create: push("create"),
        delete: push("delete"),
      })
      if (writes.length) this.commit(writes)
      return out
    })
    this.queue = run.catch(() => undefined)
    return run
  }
  getAll(...refs: Ref[]) {
    return Promise.all(refs.map((r) => r.get()))
  }
  newId() {
    return `id${String(++this.seq).padStart(5, "0")}`
  }
  /** Together or not at all. */
  commit(writes: Write[]) {
    this.writes++
    if (this.failAt === this.writes) throw new Error("the write was refused")
    if (this.deadFrom && this.writes >= this.deadFrom) throw new Error("the server stopped")
    const next = new Map(this.docs)
    for (const w of writes) {
      const cur = next.get(w.path)
      if (w.kind === "create" && cur) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 })
      if (w.kind === "update" && !cur) throw Object.assign(new Error("NOT_FOUND"), { code: 5 })
      if (w.kind === "delete") next.delete(w.path)
      else next.set(w.path, structuredClone(withoutDeleted({ ...(w.kind === "update" || w.kind === "merge" ? cur : {}), ...w.data })))
    }
    this.docs = next
  }
  /** The documents of one collection, by id. */
  all(collection: string): Map<string, Doc> {
    const out = new Map<string, Doc>()
    for (const [path, d] of this.docs) {
      const cut = path.lastIndexOf("/")
      if (path.slice(0, cut) === collection) out.set(path.slice(cut + 1), structuredClone(d))
    }
    return out
  }
}

class Ref {
  constructor(private db: MemoryFirestore, readonly path: string) {}
  get id() {
    return this.path.slice(this.path.lastIndexOf("/") + 1)
  }
  collection(name: string) {
    return new Query(this.db, `${this.path}/${name}`)
  }
  async get() {
    const d = this.db.docs.get(this.path)
    return { id: this.id, ref: this, exists: !!d, data: () => (d ? structuredClone(d) : undefined) }
  }
  async set(data: Doc, o?: { merge?: boolean }) {
    this.db.commit([{ kind: o?.merge ? "merge" : "set", path: this.path, data }])
  }
  async create(data: Doc) {
    this.db.commit([{ kind: "create", path: this.path, data }])
  }
  async update(data: Doc) {
    this.db.commit([{ kind: "update", path: this.path, data }])
  }
  async delete() {
    this.db.commit([{ kind: "delete", path: this.path }])
  }
}

class Query {
  constructor(private db: MemoryFirestore, private path: string, private steps: ((rows: [string, Doc][]) => [string, Doc][])[] = []) {}
  private with(step: (rows: [string, Doc][]) => [string, Doc][]) {
    return new Query(this.db, this.path, [...this.steps, step])
  }
  doc(id?: string) {
    return new Ref(this.db, `${this.path}/${id ?? this.db.newId()}`)
  }
  async add(data: Doc) {
    const ref = this.doc()
    await ref.create(data)
    return ref
  }
  where(field: string, op: string, value: unknown) {
    if (op === "==") return this.with((rows) => rows.filter(([, d]) => at(d, field) === value))
    if (op === ">=") return this.with((rows) => rows.filter(([, d]) => at(d, field) !== undefined && String(at(d, field)) >= String(value)))
    if (op === "in") return this.with((rows) => rows.filter(([, d]) => (value as unknown[]).includes(at(d, field))))
    if (op === "array-contains") return this.with((rows) => rows.filter(([, d]) => ((at(d, field) as unknown[]) ?? []).includes(value)))
    throw new Error(`memory-firestore: no ${op}`)
  }
  orderBy(field: string, dir: "asc" | "desc" = "asc") {
    const sign = dir === "asc" ? 1 : -1
    // As Firestore: a document without the field is left out.
    return this.with((rows) => rows.filter(([, d]) => at(d, field) !== undefined).sort(([, a], [, b]) => sign * String(at(a, field)).localeCompare(String(at(b, field)))))
  }
  limit(n: number) {
    return this.with((rows) => rows.slice(0, n))
  }
  async get() {
    const rows = this.steps.reduce((r, step) => step(r), [...this.db.all(this.path)])
    const docs = rows.map(([id, d]) => ({ id, ref: this.doc(id), exists: true, data: () => structuredClone(d) }))
    return { docs, empty: docs.length === 0, size: docs.length, forEach: (fn: (d: (typeof docs)[number]) => void) => docs.forEach(fn) }
  }
}

/**
 * Put a MemoryFirestore behind lib/firebase-admin for everything loaded after this call: `getDb()` returns it, and each
 * named database is its own empty one. No test that calls this can reach a real database.
 */
export function installMemoryFirestore(load: NodeJS.Require): { reset: (from?: MemoryFirestore) => MemoryFirestore } {
  const box = { db: new MemoryFirestore(), named: new Map<string, MemoryFirestore>() }
  const id = load.resolve("../firebase-admin")
  const exports = {
    // Without it, code that loads the module with a dynamic import (lib/ask/server.ts) sees only a default export.
    __esModule: true,
    ...(load(id) as object),
    getDb: () => box.db,
    getNamedDb: (name: string) => {
      if (!box.named.has(name)) box.named.set(name, new MemoryFirestore())
      return box.named.get(name)
    },
  }
  load.cache[id] = { id, filename: id, loaded: true, exports } as unknown as NodeJS.Module
  // `server-only` is Next's own marker, not a package this repository installs.
  const loader = load("node:module") as { _load: (request: string, ...rest: unknown[]) => unknown }
  const original = loader._load
  loader._load = (request, ...rest) => (request === "server-only" ? {} : original.call(loader, request, ...rest))
  return {
    reset(from) {
      box.db = from?.copy() ?? new MemoryFirestore()
      box.named.clear()
      return box.db
    },
  }
}

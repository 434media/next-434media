/**
 * Offline. CRM integrity fixes from the 2026-12-09 independent review:
 *
 * - M12: a lead converts once. Two concurrent conversions make one client and spend one OPP number
 *   (lib/lead-convert.ts, one transaction).
 * - M13: a client is not hard-deleted while tasks, opportunities, a converted lead or core-model records still point
 *   at it (lib/client-delete.ts). Refused, never cascaded.
 * - M14: the legacy crm_tasks_teams collection is wiped only after the unified-tasks migration has completed and the
 *   caller names it as an explicit confirmation (lib/team-tasks-delete.ts).
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { convertLeadOnce } from "../lead-convert"
import { clientDeleteRefusal } from "../client-delete"
import { TEAM_TASKS_DELETE_CONFIRM, teamTasksDeleteRefusal } from "../team-tasks-delete"
import { REF_COUNTER_COLLECTION, refCounterDocId, type RefStore, type RefTx } from "../record-refs"

const ROOT = join(__dirname, "..", "..")
const src = (p: string) => readFileSync(join(ROOT, p), "utf8")
const body = (file: string, start: string) => {
  const s = src(file)
  const from = s.indexOf(start)
  assert.ok(from >= 0, `${start} in ${file}`)
  return s.slice(from, s.indexOf("\n}\n", from))
}

/**
 * An in-memory RefStore with Firestore's guarantee: transactions on the same documents are serializable. Each
 * transaction runs alone, after a real async pause, so two calls started together genuinely interleave up to it.
 */
class SerializableStore implements RefStore {
  docs = new Map<string, Record<string, unknown>>()
  private ids = 0
  private queue: Promise<unknown> = Promise.resolve()
  key = (c: string, id: string) => `${c}/${id}`
  newId(collection: string) {
    return `${collection}-${++this.ids}`
  }
  transact<T>(fn: (tx: RefTx) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await new Promise((r) => setTimeout(r, 1))
      const writes: Array<[string, Record<string, unknown>, boolean]> = []
      const tx: RefTx = {
        get: async (c, id) => {
          const d = this.docs.get(this.key(c, id))
          return d ? { ...d } : null
        },
        set: (c, id, data, opts) => void writes.push([this.key(c, id), data, opts?.merge === true]),
      }
      const out = await fn(tx)
      for (const [k, data, merge] of writes) this.docs.set(k, merge ? { ...(this.docs.get(k) ?? {}), ...data } : data)
      return out
    })
    this.queue = run.catch(() => undefined)
    return run
  }
}

const input = (leadId: string, isOpp: boolean) => ({
  leadsCollection: "leads",
  clientsCollection: "crm_clients",
  leadId,
  client: { name: "Ana Reyes", email: "ana@acme.test", lead_source: "prospected", is_opportunity: isOpp },
  convertedAt: "2026-12-09T15:00:00.000Z",
})

// ── M12 ──

test("M12: a double-click converts once: one client, one OPP number, the other call gets the existing client", async () => {
  const store = new SerializableStore()
  store.docs.set("leads/L1", { name: "Ana Reyes", status: "engaged" })
  store.docs.set(`${REF_COUNTER_COLLECTION}/${refCounterDocId("OPP")}`, { next: 1045 })
  const [a, b] = await Promise.all([convertLeadOnce(store, input("L1", true)), convertLeadOnce(store, input("L1", true))])
  const outcomes = [a.status, b.status].sort()
  assert.deepEqual(outcomes, ["already_converted", "converted"])
  const clients = [...store.docs.keys()].filter((k) => k.startsWith("crm_clients/"))
  assert.equal(clients.length, 1, "exactly one client")
  const won = a.status === "converted" ? a : b
  const lost = a.status === "converted" ? b : a
  assert.ok(won.status === "converted" && lost.status === "already_converted")
  assert.equal(lost.clientId, won.clientId, "the second call is pointed at the first call's client")
  assert.equal(won.ref, "OPP-1045")
  assert.deepEqual(store.docs.get(`${REF_COUNTER_COLLECTION}/${refCounterDocId("OPP")}`), { next: 1046 }, "one OPP number spent")
  const lead = store.docs.get("leads/L1")
  assert.equal(lead?.converted_to_client_id, won.clientId)
  assert.equal(lead?.status, "converted")
  assert.equal(store.docs.get(`crm_clients/${won.clientId}`)?.ref, "OPP-1045")
})

test("M12: a client that is not an opportunity spends no OPP number; a missing lead writes nothing", async () => {
  const store = new SerializableStore()
  store.docs.set("leads/L2", { name: "B" })
  const r = await convertLeadOnce(store, input("L2", false))
  assert.equal(r.status, "converted")
  assert.equal(store.docs.has(`${REF_COUNTER_COLLECTION}/${refCounterDocId("OPP")}`), false)
  const before = store.docs.size
  assert.deepEqual(await convertLeadOnce(store, input("nope", true)), { status: "not_found" })
  assert.equal(store.docs.size, before)
})

test("M12: the convert route creates the client only through the transaction", () => {
  const route = src("app/api/admin/leads/[id]/convert/route.ts")
  assert.match(route, /convertLeadToClient\(id, newClient, auth\.session\.email\)/)
  assert.doesNotMatch(route, /createClient\(|updateLead\(/, "no check-then-create outside the transaction")
  assert.match(route, /already_converted[\s\S]*?status: 409/)
  assert.match(body("lib/firestore-crm.ts", "export async function convertLeadToClient"), /convertLeadOnce\(firestoreRefStore\(db\)/)
})

// ── M13 ──

test("M13: a client still referenced is refused, naming what points at it; an unreferenced one may go", () => {
  assert.equal(clientDeleteRefusal({ tasks: 0, opportunities: 0, leads: 0, coreRecords: 0 }), null)
  for (const k of ["tasks", "opportunities", "leads", "coreRecords"] as const) {
    const d = { tasks: 0, opportunities: 0, leads: 0, coreRecords: 0, [k]: 1 }
    assert.ok(clientDeleteRefusal(d), `a client with one ${k} reference must not be deleted`)
  }
  assert.match(clientDeleteRefusal({ tasks: 2, opportunities: 0, leads: 1, coreRecords: 0 }) ?? "", /2 tasks, 1 converted lead/)
})

test("M13: deleteClient checks every dependent before deleting, and the route answers 409 without cascading", () => {
  const del = body("lib/firestore-crm.ts", "export async function deleteClient")
  assert.ok(del.indexOf("getClientDependents(id, maySee)") >= 0 && del.indexOf("getClientDependents(id, maySee)") < del.indexOf("deleteDocument("))
  assert.match(del, /clientDeleteRefusal\(dependents\)\) return \{ deleted: false/)
  const deps = body("lib/firestore-crm.ts", "export async function getClientDependents")
  for (const needle of [
    "getUnifiedTasks({ client_id: id })",
    "getUnifiedTasks({ opportunity_id: id })",
    '.where("client_id", "==", id)',
    '.where("converted_to_client_id", "==", id)',
    "CRM_COLLECTIONS.PEOPLE",
    "CRM_COLLECTIONS.ORGANIZATIONS",
  ]) {
    assert.ok(deps.includes(needle), `dependents include ${needle}`)
  }
  assert.doesNotMatch(deps, /\.delete\(/, "nothing is cascaded")
  const route = body("app/api/admin/crm/clients/route.ts", "export async function DELETE")
  assert.match(route, /if \(!result\.deleted\)[\s\S]*?status: 409/)
})

// ── M14 ──

test("M14: crm_tasks_teams is wiped only after the migration and with the explicit confirmation", () => {
  assert.equal(teamTasksDeleteRefusal({ migrated: false, confirm: TEAM_TASKS_DELETE_CONFIRM })?.status, 409, "no confirmation overrides an unfinished migration")
  assert.equal(teamTasksDeleteRefusal({ migrated: false, confirm: null })?.status, 409)
  assert.equal(teamTasksDeleteRefusal({ migrated: true, confirm: null })?.status, 400)
  assert.equal(teamTasksDeleteRefusal({ migrated: true, confirm: "yes" })?.status, 400)
  assert.equal(teamTasksDeleteRefusal({ migrated: true, confirm: "crm_tasks_teams" }), null)
})

test("M14: the delete-team route refuses before it deletes, on a fresh migration read", () => {
  const route = body("app/api/admin/crm/tasks/delete-team/route.ts", "export async function DELETE")
  const refusal = route.indexOf("teamTasksDeleteRefusal(")
  assert.ok(refusal > 0 && refusal < route.indexOf("deleteAllTasksFromOwner("))
  assert.ok(route.indexOf("invalidateTaskMigrationFlag()") < refusal, "the migration flag is read fresh")
  assert.match(route, /migrated: await isTaskMigrationCompleted\(\)/)
  assert.match(route, /searchParams\.get\("confirm"\)/)
})

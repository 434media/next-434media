/**
 * The 434 connector's deal tools, the reads and writes (TSK-180; ./deals.ts decides).
 *
 * The order of every call: who may use the tools at all, and never Slack, before anything is read; the input; the
 * version, the deal floor and the switch, and for a write the hourly limit; then the CRM read fresh; then whose the deal
 * is. Only then is anything written.
 *
 * Who may use them: the founder's sign-in, and anyone whose roster record holds `connector:deals` (./permissions.ts).
 * Whose deals each then finds is lib/deal-owners.ts and lib/deal-amounts.ts, as in the admin: the founder every one,
 * anyone else those they created or are assigned. A deal that is not theirs reads as an id nobody has, and the check for
 * a double looks only at deals they may see, so nothing here says that another person's deal exists.
 *
 * A write goes through the services the admin uses: lib/firestore-crm.ts createClient and updateClient, which stamp the
 * two owners, and lib/opportunity-won.ts for a win. The owner is the person who signed in, never their assistant.
 *
 * The ledger is ./work-server.ts countedWrite. The entry that closes a write carries the deal's history: a `record_edit`
 * Activity with each field before and after, who asked and which assistant did it. It is private, so the founder alone
 * reads it: it holds amounts, and Activities are not filtered by whose the deal is.
 *
 * What a refusal, a log line or the ledger may hold: fixed words, a code and a record id. Only the person's own reply
 * names a deal, a client or an amount.
 *
 * Unlike the contact tools, the switch stops the read too (Stop all, Chief of Staff off).
 *
 * Server only. `DealDeps` is injectable so the tests run on the in-memory stores.
 */
import type { AgentTx } from "../agent/ledger-server"
import { editActivity, type Change } from "../ask/edits"
import { clientSaveFor, clientsForViewer } from "../deal-amounts"
import { dealViewerAt } from "../deal-owners"
import type { NewClient } from "../firestore-crm"
import { CRM_COLLECTIONS, type ClientRecord } from "../../types/crm-types"
import { NOTHING, loggableId } from "./contacts"
import {
  DEAL_FIELDS, accountFor, alikeDealRefusal, checkCreateDeal, checkReadDeal, checkUpdateDeal, dealNotFound, dealRecord, dealRevision, dealUpdates, dealsAlike, newDeal, searchDeals,
  type CreateDealInput, type DealRecord, type DealRow, type ReadDealInput, type UpdateDealInput,
} from "./deals"
import { DEAL_PERMISSION } from "./permissions"
import { CREATE_DEAL_OBJECTIVE, UPDATE_DEAL_OBJECTIVE, WorkRefused, provenance, workAllowed } from "./work"
import { countedWrite, gate, liveWorkDeps, notInSlack, versionGate, type RecentTask, type WorkCaller, type WorkDeps } from "./work-server"

const DEALS = CRM_COLLECTIONS.CLIENT_RECORDS

export interface DealDeps extends WorkDeps {
  /** Every client record, accounts and deals, read now. Throws when it cannot be read. */
  clients: () => Promise<ClientRecord[]>
  /** One record, read now, or null. */
  client: (id: string) => Promise<ClientRecord | null>
  /** The records a list shows: accounts moved to the Lookup left out. Give it every record, since a deal keeps its account. */
  listed: (clients: ClientRecord[]) => Promise<ClientRecord[]>
  create: (data: NewClient, createdBy: string) => Promise<ClientRecord>
  update: (id: string, updates: Partial<ClientRecord>) => Promise<ClientRecord>
  /** What follows a save in the admin: the won event, on the move to Won only (lib/opportunity-won.ts). */
  afterUpdate: (before: ClientRecord, after: ClientRecord) => void
}

/** Every deal tool's first check, before anything is read. */
function mayUseDeals(caller: WorkCaller): void {
  notInSlack(caller)
  if (caller.actor !== "founder" && caller.deals !== true) {
    throw new WorkRefused(`You do not have the deal tools on the connector. The founder gives them, as ${DEAL_PERMISSION} on your roster record. ${NOTHING}`, "deals-not-held")
  }
}

/** Whose deals these are: always the person who signed in, never their assistant. */
const dealViewer = (caller: WorkCaller) => dealViewerAt(caller.email, caller.actor === "founder")

const unreadable = () => new WorkRefused(`The CRM could not be read just now. Try again in a minute. ${NOTHING}`, "crm-unreadable")

/** The deals this person may see and, when asked for, the client accounts, from one fresh read. */
async function records(deps: DealDeps, caller: WorkCaller): Promise<{ deals: ClientRecord[]; accounts: () => Promise<ClientRecord[]> }> {
  const all = await deps.clients().catch(() => { throw unreadable() })
  const viewer = dealViewer(caller)
  return {
    deals: clientsForViewer(all, viewer).filter((c) => c.is_opportunity),
    accounts: async () => clientsForViewer(await deps.listed(all), viewer).filter((c) => !c.is_opportunity),
  }
}

const changedSince = (id: string) => new WorkRefused(`That deal has changed since you read it. Read it again, then decide. ${NOTHING}`, "changed", loggableId(id))

/** Whether such a write is under way: a ledger task still running, made in the last minute. The connector's calls end at 30 seconds. */
const underWay = (recent: RecentTask[], now: string, same: (t: RecentTask) => boolean) =>
  recent.some((t) => t.state === "running" && Date.parse(String(t.createdAt)) >= Date.parse(now) - 60_000 && same(t))

/** A service's error as a refusal in fixed words. It may have stopped between two writes, and says so. */
const asRefusal = (about?: string) => (e: unknown): WorkRefused => {
  if (e instanceof WorkRefused) return e
  console.error("[connector-434] a deal write failed:", e instanceof Error ? e.name : "unknown", (e as { code?: unknown } | null)?.code ?? "")
  return new WorkRefused(`It stopped before it finished, so part of it may be done. ${about ? "Read the deal again" : "Search for it with read_deal"} before you try anything else.`, "unfinished", about)
}

const NO_HISTORY = "The deal was saved, but its history entry was not. Tell the founder."

/** A write's history entry: who asked, which assistant did it, and each field before and after. */
function historyOf(deps: DealDeps, caller: WorkCaller, c: { skillVersion: string; assistant: string }, what: "created" | "changed", deal: { id: string; title: string; changes: Change[] }, taskId: string) {
  const at = deps.now(), activityId = `${taskId}-history`
  const activity = editActivity({
    title: deal.title, changes: deal.changes, by: caller.email, at, taskId: deal.id, turnTaskId: taskId, collection: DEALS, visibility: "private",
    summary: `Deal ${what} from the connector: ${deal.changes.map((x) => x.field).join(", ")}`,
    connector: { by: caller.actor, ...provenance(c.skillVersion), assistant: c.assistant, ...(caller.client ? { client: caller.client } : {}) },
  })
  return (tx: AgentTx) => {
    tx.createDoc(CRM_COLLECTIONS.ACTIVITIES, activityId, activity)
    // Already decided, so it never waits in the inbox.
    tx.createDoc(CRM_COLLECTIONS.ACTIVITY_TRIAGE, activityId, { decision: "save", by: caller.email, at, activity_id: activityId })
  }
}

// ── read_deal ────────────────────────────────────────────────────────────────────────────────────────────────────

/** read_deal: one deal by id, with its revision; or a search. A search that finds one deal reads it whole. */
export async function readDeal(deps: DealDeps, caller: WorkCaller, input: ReadDealInput): Promise<{ deal: DealRecord } | { matched: number; deals: DealRow[] }> {
  mayUseDeals(caller)
  const c = checkReadDeal(input)
  await versionGate(deps, caller, c.skillVersion, "deals")
  const off = workAllowed(await deps.controls())
  if (off) throw off
  const { deals } = await records(deps, caller)
  let id: string
  if ("query" in c) {
    const hits = searchDeals(deals, c.query)
    if (hits.matched !== 1) return hits
    id = hits.deals[0].id
  } else id = c.id
  const found = deals.find((d) => d.id === id)
  if (!found) throw dealNotFound()
  return { deal: dealRecord(found) }
}

// ── create_deal ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface CreatedDeal {
  id: string
  ref: string | null
  created: true
  client: string
  client_id: string | null
  title: string
  stage: string
  notice?: string
}

/** create_deal: one deal, created by and assigned to the person, and linked to the client's account when there is one. */
export async function createDeal(deps: DealDeps, caller: WorkCaller, input: CreateDealInput): Promise<CreatedDeal> {
  mayUseDeals(caller)
  const c = checkCreateDeal(input, deps.now())
  await gate(deps, caller, c.skillVersion, { floor: "deals" })
  const read = await records(deps, caller)
  const account = accountFor(await read.accounts(), c.client)
  const refuseDouble = (deals: ClientRecord[]) => {
    const alike = c.differentWork ? [] : dealsAlike(deals, c, account)
    if (alike.length) throw alikeDealRefusal(alike)
  }
  refuseDouble(read.deals)
  const record = newDeal(c, account, caller.assignee)

  const { out, closed } = await countedWrite(deps, caller, {
    noun: "deal", objective: CREATE_DEAL_OBJECTIVE, collection: DEALS, reasonCode: "deal-created", asRefusal: asRefusal(),
    refuse: (recent, now) => underWay(recent, now, (t) => t.objective === CREATE_DEAL_OBJECTIVE && t.requestedBy === caller.actor)
      ? new WorkRefused(`Another deal of yours is being created right now. Try again in a minute. ${NOTHING}`, "busy") : null,
    write: async () => {
      // Once more, now that no other create of theirs is under way: of two at once, the second finds the first's deal.
      refuseDouble((await records(deps, caller)).deals)
      return deps.create(record, caller.email)
    },
    history: (made, taskId) => {
      const first = dealRecord({ ...record, id: made.id } as ClientRecord)
      const changes = ([...DEAL_FIELDS, "client_id", "assigned_to"] as const).flatMap((field): Change[] => {
        const after = first[field]
        return !after || (Array.isArray(after) && !after.length) ? [] : [{ field, before: null, after, winner: "crm" }]
      })
      return historyOf(deps, caller, c, "created", { id: made.id, title: c.title, changes }, taskId)
    },
  })
  const notices = [
    ...(account ? [] : ["The CRM holds no client account by that name, so the deal carries the name alone."]),
    ...(closed ? [] : [NO_HISTORY]),
  ]
  return {
    id: out.id, ref: out.ref ?? null, created: true, client: record.company_name, client_id: account?.id ?? null, title: c.title, stage: c.stage,
    ...(notices.length ? { notice: notices.join(" ") } : {}),
  }
}

// ── update_deal ──────────────────────────────────────────────────────────────────────────────────────────────────

/** update_deal: the nine fields, on the deal exactly as it was last read. Only what changed is written. */
export async function updateDeal(deps: DealDeps, caller: WorkCaller, input: UpdateDealInput): Promise<{ id: string; ref: string | null; changed: string[]; notice?: string }> {
  mayUseDeals(caller)
  const c = checkUpdateDeal(input, deps.now())
  await gate(deps, caller, c.skillVersion, { floor: "deals" })
  const read = await records(deps, caller)
  const found = read.deals.find((d) => d.id === c.id)
  if (!found) throw dealNotFound()
  const { id } = found, about = loggableId(id), ref = found.ref ?? null
  if (found.is_archived) throw new WorkRefused(`That deal is archived. It is restored in the admin first. ${NOTHING}`, "archived", about)
  if (dealRevision(found) !== c.revision) throw changedSince(id)
  const account = c.client === undefined ? null : accountFor(await read.accounts(), c.client, found.client_id)
  const { updates, changes } = dealUpdates(found, c, account)
  if (!changes.length) return { id, ref, changed: [], notice: "The deal already reads that way, so nothing was written." }

  const { out, closed } = await countedWrite(deps, caller, {
    noun: "deal", objective: UPDATE_DEAL_OBJECTIVE, collection: DEALS, about, reasonCode: "deal-edited", asRefusal: asRefusal(about),
    // One change to a deal at a time, so two moves to Won at once are one win.
    refuse: (recent, now) => underWay(recent, now, (t) => t.objective === UPDATE_DEAL_OBJECTIVE && t.lineage?.event === `${DEALS}:${id}`)
      ? new WorkRefused(`That deal is being changed right now. Try again in a minute. ${NOTHING}`, "busy", about) : null,
    write: async () => {
      // Read once more just before the write: whose it is, and that it still reads as it did.
      const before = await deps.client(id)
      // It was there a moment ago, and a read that fails gives null too (lib/firestore-crm.ts getById).
      if (!before) throw unreadable()
      const save = clientSaveFor(updates as Partial<ClientRecord>, dealViewer(caller), before)
      if ("error" in save) throw dealNotFound()
      if (dealRevision(before) !== c.revision) throw changedSince(id)
      const after = await deps.update(id, save.updates)
      deps.afterUpdate(before, after)
      return { id, ref: after.ref ?? ref }
    },
    history: (_, taskId) => historyOf(deps, caller, c, "changed", { id, title: found.title || dealRecord(found).client, changes }, taskId),
  })
  const confidence = changes.find((x) => x.field === "confidence")
  const notices = [
    ...(confidence ? [`Its confidence is now ${confidence.after}%, as the admin's board sets it with that stage.`] : []),
    ...(changes.some((x) => x.field === "client") && found.contacts?.length ? ["The contact people on the deal were not changed: check them in the admin."] : []),
    ...(closed ? [] : [NO_HISTORY]),
  ]
  return { id, ref: out.ref, changed: changes.map((x) => x.field), ...(notices.length ? { notice: notices.join(" ") } : {}) }
}

/** The live stores. `publishedVersion` is the connector's served Chief of Staff version (app/api/434/mcp/route.ts). */
export async function liveDealDeps(publishedVersion: () => Promise<string | null>): Promise<DealDeps> {
  const [work, { createClient, getClientById, getClients, updateClient }, { withoutLookupRows }, { afterClientUpdate }] = await Promise.all([
    liveWorkDeps(publishedVersion), import("../firestore-crm"), import("../core-model/client-rows"), import("../opportunity-won"),
  ])
  return {
    ...work,
    clients: () => getClients({ fresh: true, strict: true }),
    client: (id) => getClientById(id),
    listed: withoutLookupRows,
    create: (data, createdBy) => createClient(data, createdBy),
    update: (id, updates) => updateClient(id, updates),
    afterUpdate: afterClientUpdate,
  }
}

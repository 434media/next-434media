// Runs that add people to the CRM (TSK-117; the plan's 5.4). The rules are in ./cleanup-add.ts; the runs, their lease,
// cursor and batches are ./cleanup-server.ts's own. Used only by the founder-only routes under
// app/api/admin/core/cleanup/**: an agent sends the list (add-plan), which writes no contact, and the founder's click on
// the Cleanup screen carries it out. Nothing here reaches Mailchimp or Google, and nothing it writes waits in the inbox.
//
// A batch can stop at any write and be run again. Nothing keeps a list of what is half done; the records say it:
//   - a person or company the run makes carries `saved_by_run`, and one it restores `restored_by_run`, each in the write
//     that made or restored it. A rerun finds them, and finishes the company, the link, the note and the history entry;
//   - each of those is found before it is made, or has an id of its own (recordOnce), so none is written twice;
//   - Undo goes by the same two stamps. `updated_at` as the run left it means nobody has edited the record since.

import { invalidateActivities } from "@/lib/firestore-activities"
import { listIcpCohorts } from "@/lib/firestore-icp-cohorts"
import { invalidateOrganizations, listOrganizations } from "@/lib/firestore-organizations"
import { listPeople } from "@/lib/firestore-people"
import type { LookupMark, Organization, Person } from "@/types/core-model"
import { addLine, classifyAdd, hasNameIn, indexPeople, isOwnAddress, mayComeBack, type AddItem, type AddRequest, type LeftOut } from "./cleanup-add"
import { CLEANUP_BATCH, claim, finishBatch, freshCoreView, inGroups, proposeRun, readItems, runs, type AddRun, type CleanupProgress, type Outcome } from "./cleanup-server"
import { firestoreCoreStore as store } from "./firestore-store"
import { normalizeEmail } from "./identity"
import { isInLookup } from "./lookup-mark"
import { restoreFromLookup, returnToLookup, type LookupKind } from "./lookup-move"
import type { BuiltCoreView, Viewer } from "./read"
import { CoreRuleError, DuplicateError, ensureAffiliation, ensureOrganization, ensurePerson, recordOnce } from "./service"
import { effectiveVisibility } from "./visibility"

/** One plan's most, so its reads fit one request. */
const MAX_REQUESTS = 2000

/** The add plan's request body. An entry without a usable address is kept, so the plan counts it as left out. */
export function addRequest(body: Record<string, unknown> | null): AddRequest {
  const list = (v: unknown, name: string): unknown[] => {
    if (v === undefined || v === null) return []
    if (!Array.isArray(v)) throw new CoreRuleError(`${name} must be a list.`)
    return v
  }
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "")
  const people = list(body?.people, "people").map((raw) => {
    const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
    return {
      email: text(p.email, 320),
      name: text(p.name, 200) || undefined,
      sources: Array.isArray(p.sources) ? p.sources.map((s) => text(s, 80)).filter(Boolean).slice(0, 10) : [],
    }
  })
  const restore_ids = list(body?.restore_ids, "restore_ids").map((id) => text(id, 300)).filter(Boolean)
  if (!people.length && !restore_ids.length) throw new CoreRuleError("Name at least one person to add or restore.")
  if (people.length + restore_ids.length > MAX_REQUESTS) throw new CoreRuleError(`A plan takes at most ${MAX_REQUESTS.toLocaleString("en-US")} people. Send the rest in another once this one is added.`)
  return { people, restore_ids }
}

/** The whole view, refused when part of it could not be read: a missing list would make its people look new. */
async function wholeView(): Promise<BuiltCoreView> {
  const view = await freshCoreView()
  if (view.warnings.length) throw new CoreRuleError(`Part of the CRM could not be read (${view.warnings.join("; ")}). Nothing was added; try again.`, 502, "incomplete")
  return view
}

/** The stored person who holds an address: one taken off their record stays theirs, and a merge is followed. */
async function holderOf(email: string): Promise<Person | null> {
  let p = await store.findPersonByEmail(email)
  for (let i = 0; p?.merged_into && i < 5; i++) p = await store.getPerson(p.merged_into)
  return p
}

/** Make an add plan: classify every request and store the answer as a proposed run. Writes no contact. */
export async function planAdd(input: AddRequest & { actor: string; now?: string }): Promise<AddRun & { left_out: LeftOut[] }> {
  const view = await wholeView()
  const { byEmail } = indexPeople(view.people)
  const unknown = Array.from(new Set(input.people.map((p) => normalizeEmail(p.email)))).filter((e) => e && !byEmail.has(e))
  const claimed = new Map<string, Person>()
  for (let i = 0; i < unknown.length; i += 25) {
    await Promise.all(
      unknown.slice(i, i + 25).map(async (e) => {
        const p = await holderOf(e)
        if (p) claimed.set(e, p)
      }),
    )
  }
  const { items, counts, left_out } = classifyAdd(view, input, claimed)
  const run = await proposeRun<AddRun>(items, {
    kind: "add",
    created_at: input.now ?? new Date().toISOString(),
    created_by: input.actor,
    counts,
    line: addLine(counts),
    inputs: { people: input.people.length, restore_ids: input.restore_ids.length },
  })
  return { ...run, left_out }
}

/** What one batch of an add works from. */
interface AddBatch {
  run: AddRun
  actor: string
  viewer: Viewer
  now: string
  view: BuiltCoreView
  index: ReturnType<typeof indexPeople>
  cohorts: Awaited<ReturnType<typeof listIcpCohorts>>
  /** Two people of one company in a group share its one lookup, restore or creation. */
  stored: Map<string, Promise<Organization | "stays_out" | null>>
  companies: Map<string, Promise<string | null>>
}

function once<T>(memo: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const cur = memo.get(key) ?? make()
  memo.set(key, cur)
  return cur
}

/** The stored company on a domain, brought back first if it is in the Lookup and may come back. Null when there is none. */
const storedCompany = (b: AddBatch, domain: string) =>
  once(b.stored, domain, async () => {
    const o = await store.findOrganizationByDomain(domain)
    const brought = o?.restored_by_run?.run_id === b.run.id
    if (!o || (!isInLookup(o) && !brought)) return o
    // Someone moved it out again since this run made it or brought it back.
    if (isInLookup(o) && (brought || o.saved_by_run === b.run.id || !mayComeBack(o))) return "stays_out"
    return (await restoreFromLookup(store, { kind: "organization", id: o.id, actor: b.actor, viewer: b.viewer, via: "cleanup", run_id: b.run.id, forAddRun: true })) as Organization
  })

/** The company a new person is linked to, by the company rule: the one on their business domain, made if there is none. */
const companyFor = (b: AddBatch, domain: string) =>
  once(b.companies, domain, async () => {
    const o = await storedCompany(b, domain)
    if (o === "stays_out") return null
    // A restored company keeps its own fields. Any other is matched as every arrival matches it.
    if (o?.restored_by_run?.run_id === b.run.id) return o.id
    // One the old lists show on this domain is linked as it is, rather than copied.
    const old = o ? undefined : b.view.organizations.find((x) => x.read_only && x.domain === domain)
    return old?.id ?? (await ensureOrganization(store, { website: domain, saved_by_run: b.run.id, mayOpen: true }, b.cohorts))?.id ?? null
  })

/** The person an `add` item makes, or made in a batch that stopped. Null: someone holds the address or name since the plan. */
async function addPerson(b: AddBatch, item: Extract<AddItem, { action: "add" }>): Promise<Person | null> {
  const holder = (await holderOf(item.email)) ?? b.index.byEmail.get(item.email)
  if (holder) return holder.saved_by_run === b.run.id && !isInLookup(holder) ? holder : null
  if (hasNameIn(b.index.names, item.name)) return null
  const { person, created } = await ensurePerson(store, {
    contact: { name: item.name, email: item.email },
    source: "manual",
    at: b.now,
    relationship: "business",
    actor: b.actor,
    saved_by_run: b.run.id,
  })
  return created ? person : null
}

async function restorePerson(b: AddBatch, id: string): Promise<Person | null> {
  const p = await store.getPerson(id)
  if (!p || p.merged_into) return null
  const brought = p.restored_by_run?.run_id === b.run.id
  // Restored, moved or marked by someone since the plan.
  if (isInLookup(p) ? brought || !mayComeBack(p) || p.emails.some(isOwnAddress) : !brought) return null
  return (await restoreFromLookup(store, { kind: "person", id, actor: b.actor, viewer: b.viewer, via: "cleanup", run_id: b.run.id, forAddRun: true })) as Person
}

async function addOne(b: AddBatch, item: AddItem): Promise<Outcome> {
  try {
    const person = item.action === "add" ? await addPerson(b, item) : await restorePerson(b, item.id)
    if (!person) return "skipped"
    let company: string | null = null
    if (item.action === "restore") {
      if (item.company) await storedCompany(b, item.company)
    } else {
      // Edited since a batch stopped: their company is that person's business now.
      if (item.company && person.updated_at === person.created_at) company = await companyFor(b, item.company)
      if (company) await ensureAffiliation(store, person.id, company, "works_at", undefined, b.run.id)
      await recordOnce(
        store,
        `cleanup-add_${b.run.id}_${person.id}`,
        {
          type: "note",
          source: "manual",
          occurred_at: b.now,
          contact: { name: person.name, email: item.email },
          person_id: person.id,
          summary: `Added in the CRM rebuild${item.sources.length ? ` from: ${item.sources.join(", ")}` : ""}`,
          visibility: effectiveVisibility(person),
          created_by: b.actor,
        },
        b.actor,
      )
    }
    await runs()
      .doc(b.run.id)
      .collection("moves")
      .doc(`person_${person.id}`)
      .set({ kind: "person", id: person.id, at: b.now, action: item.action, ...(company ? { organization_id: company } : {}) }, { merge: true })
    return "moved"
  } catch (e) {
    if (e instanceof DuplicateError) return "skipped"
    if (e instanceof CoreRuleError && (e.code === "not_in_lookup" || e.code === "not_found" || e.code === "merged")) return "skipped"
    return { error: e instanceof Error ? e.message : "unknown error" }
  }
}

const ofRun = (run: AddRun) => (r: Person | Organization) => r.saved_by_run === run.id || r.restored_by_run?.run_id === run.id

/** Add the run's next batch. Resumes at the cursor; stops at the first failure and says so. */
export async function addCleanupBatch(runId: string, actor: string, viewer: Viewer, size = CLEANUP_BATCH): Promise<CleanupProgress<AddRun>> {
  // Read before the run is claimed: a failed read then holds up nothing.
  const [view, cohorts] = await Promise.all([wholeView(), listIcpCohorts()])
  const now = new Date().toISOString()
  const run = await claim(runId, "add", ["proposed", "running", "stopped"], "running", now)
  const items = await readItems<AddItem>(runId, run.cursor, Math.min(size, run.total - run.cursor))
  const b: AddBatch = { run, actor, viewer, now, view, index: indexPeople(view.people), cohorts, stored: new Map(), companies: new Map() }
  const batch = await inGroups(items, (item) => addOne(b, item))
  invalidateOrganizations()
  return finishBatch<AddRun>(run, "add", actor, batch, { companies: (await listOrganizations()).filter(ofRun(run)).length })
}

/** Whether anyone but this run has worked on the record since `since`, in ways its own `updated_at` does not show. */
function usedSince(run: AddRun, kind: LookupKind, record: Person | Organization, since: string, view: BuiltCoreView): boolean {
  const made = record.saved_by_run === run.id
  const key = kind === "person" ? "person_id" : "organization_id"
  if (view.activities.some((a) => a[key] === record.id && a.created_at > since && !a.id.startsWith("cleanup-"))) return true
  // A record from an old list, arrived since, shows through the one this run made.
  const shown = (kind === "person" ? view.people : view.organizations).find((r) => r.id === record.id)
  if (made && (shown?.legacy_refs.length ?? 0) > record.legacy_refs.length) return true
  if (kind === "person") return view.affiliations.some((a) => a.person_id === record.id && a.created_at > since && a.saved_by_run !== run.id)
  // Someone in the CRM is at this company, by a link the run's own Undo does not end.
  const crm = new Set(view.people.filter((p) => !isInLookup(p)).map((p) => p.id))
  const reopened = new Set(made ? [] : record.restored_by_run?.mark.before.ended_links.map((l) => l.id))
  return view.affiliations.some((a) => a.organization_id === record.id && crm.has(a.person_id) && !reopened.has(a.id) && (made || a.created_at > since))
}

/** Put one record in the Lookup: under a new mark if the run made it, under the mark it had if the run restored it. */
async function undoOne(run: AddRun, kind: LookupKind, record: Person | Organization, view: BuiltCoreView, actor: string, viewer: Viewer, now: string): Promise<Outcome> {
  const made = record.saved_by_run === run.id
  const stamp = made ? undefined : record.restored_by_run
  const since = stamp?.at ?? record.created_at
  const current = record.archived
  // Already there by this Undo, in a batch that stopped before the end: finish it.
  const begun = !!current && (stamp ? current.at === stamp.mark.at && current.by === stamp.mark.by && current.run_id === stamp.mark.run_id : current.run_id === run.id)
  if (!begun && (current || record.merged_into || record.updated_at !== since || usedSince(run, kind, record, since, view))) return "skipped"
  const fresh: LookupMark = { at: now, by: actor, reason: "not-tied", via: "cleanup", run_id: run.id, before: { ended_links: [] } }
  try {
    await returnToLookup(store, { kind, id: record.id, run_id: run.id, mark: stamp?.mark ?? (begun ? current : undefined) ?? fresh, unchangedSince: since, actor, viewer })
    return "moved"
  } catch (e) {
    if (e instanceof CoreRuleError && ["changed", "already_in_lookup", "not_found", "merged"].includes(e.code ?? "")) return "skipped"
    return { error: e instanceof Error ? e.message : "unknown error" }
  }
}

/**
 * Undo the run's next batch: what it added or restored goes to the Lookup, people before companies, and nothing is
 * deleted. A record edited, moved or used since is left as it is and counted.
 */
export async function undoAddBatch(runId: string, actor: string, viewer: Viewer, size = CLEANUP_BATCH): Promise<CleanupProgress<AddRun>> {
  const now = new Date().toISOString()
  const run = await claim(runId, "add", ["running", "stopped", "done", "undoing"], "undoing", now)
  const moves = runs().doc(runId).collection("moves")
  /** What each record's Undo came to, by kind and id: written once it is settled, so the counts hold however it stops. */
  const settled = new Map<string, "undone" | "left">()
  for (const d of (await moves.get()).docs) {
    const undo = d.data().undo
    if (undo === "undone" || undo === "left") settled.set(d.id, undo)
  }
  invalidateActivities()
  let view = await freshCoreView()
  const pending = <T extends Person | Organization>(kind: LookupKind, all: T[]) => all.filter((r) => ofRun(run)(r) && !settled.has(`${kind}_${r.id}`))
  const people = pending("person", await listPeople())
  const organizations = pending("organization", await listOrganizations())

  const undo = (kind: LookupKind) => async (record: Person | Organization): Promise<Outcome> => {
    const outcome = await undoOne(run, kind, record, view, actor, viewer, now)
    if (typeof outcome === "object") return outcome
    const result = outcome === "moved" ? "undone" : "left"
    try {
      await moves.doc(`${kind}_${record.id}`).set({ kind, id: record.id, undo: result, undo_at: now, undo_by: actor }, { merge: true })
    } catch (e) {
      return { error: e instanceof Error ? e.message : "unknown error" }
    }
    settled.set(`${kind}_${record.id}`, result)
    return outcome
  }
  let out = await inGroups(people.slice(0, size), undo("person"))
  const room = size - Math.min(people.length, size)
  if (!out.error && room && organizations.length) {
    // Read again: a company is in use only if someone is still in the CRM after the people above.
    if (people.length) view = await freshCoreView()
    const more = await inGroups(organizations.slice(0, room), undo("organization"))
    out = { done: out.done + more.done, skipped: out.skipped + more.skipped, processed: out.processed + more.processed, error: more.error }
  }

  const { done, skipped, error } = out
  const finished = !error && out.processed === people.length + organizations.length
  const at = new Date().toISOString()
  const count = (x: "undone" | "left") => Array.from(settled.values()).filter((v) => v === x).length
  const patch: Partial<AddRun> = {
    restored: count("undone"),
    undo_skipped: count("left"),
    batches: [...run.batches, { at, by: actor, action: "undo", done, skipped, ...(error ? { error } : {}) }],
    status: finished ? "undone" : "undoing",
    lease_until: "",
    error: error ?? "",
    ...(finished ? { undone_at: at } : {}),
  }
  await runs().doc(runId).update(patch)
  return { run: { ...run, ...patch }, done, skipped, finished }
}

/**
 * The 434 connector's contact tools, the reads and writes (TSK-116; ./contacts.ts decides).
 *
 * The order of every call: his sign-in only and never Slack, before anything is read; the input; the version, the
 * contact floor and, for a write, the switch and the hourly limits (./work-server.ts gate); then the CRM and the Lookup
 * built fresh, the contact found there, and the rules on it. Only then is anything written.
 *
 * A write goes through the services the admin uses, so their rules hold here too: lib/core-model/service.ts
 * recordArrival for an add, edit.ts for a change (the cold-prospect lock, a client never reverts, one person per email),
 * lookup-move.ts for a remove and a restore (a mark on the record; nothing is deleted). Each writes its own history
 * entry, naming the assistant. None of them takes consent, stage, source, country or location from here.
 *
 * The ledger: the `agent_task` is written first, `running`, in the transaction that counts the hour's writes, then
 * closed as `done` or `failed`. So a call that stops part-way is still counted and on record (the sweep in
 * lib/agent/sweep.ts closes it as failed), and ten removes an hour holds however many calls arrive at once.
 *
 * What a refusal or a log line may hold: fixed words, a code and a record id. The services' own errors can name an email
 * or a company, so none is passed on.
 *
 * Server only. `ContactDeps` is injectable so the tests run on the in-memory stores.
 */
import { advance, buildEntry, canMove, newTask } from "../agent/ledger"
import { step } from "../agent/ledger-server"
import type { ClientRecord, Lead, Task } from "../../types/crm-types"
import type { Person } from "../../types/core-model"
import { editPersonRecord } from "../core-model/edit"
import { isInLookup } from "../core-model/lookup-mark"
import { moveToLookup, restoreFromLookup } from "../core-model/lookup-move"
import { saveOldPerson } from "../core-model/old-records"
import { CoreRuleError, DuplicateError, recordArrival, type CoreStore } from "../core-model/service"
import { canSee, type VisibilityViewer } from "../core-model/visibility"
import { domainFromEmail } from "../core-model/identity"
import { visibleTasks } from "../founder-rows"
import type { CohortLike } from "../prospecting/cohort-match"
import { REF_COUNTER_COLLECTION } from "../record-refs"
import {
  NOTHING, alikeRefusal, bookkeeperHeld, bookkeeperRefusal, bookkeeperStored, companiesNamed, checkAddContact, checkReadContact, checkRemoveContact, checkUpdateContact, companyInLookup, companyTarget, contactEdit, contactRecord, contactRevision,
  duplicateRefusal, duplicatesOf, findContact, isBookkeeperTitle, isProtected, loggableId, lookupNote, mayUse, notFound, openItemsOf, protectedContacts, reachesProtected, removedNote, searchContacts,
  type AddContactInput, type ContactAction, type ContactRecord, type ContactRow, type ContactViews, type FoundContact, type OpenItems, type ReadContactInput, type RemoveContactInput, type StoredContacts, type UpdateContactInput,
} from "./contacts"
import { ADD_CONTACT_OBJECTIVE, REMOVES_PER_HOUR, REMOVE_CONTACT_OBJECTIVE, RESTORE_CONTACT_OBJECTIVE, UPDATE_CONTACT_OBJECTIVE, WORK_SKILL, WRITES_PER_HOUR, WorkRefused, addInProgress, removesInLastHour, workAllowed, writesInLastHour } from "./work"
import { gate, hourBefore, liveWorkDeps, notInSlack, versionGate, viewerOf, writeLimit, type WorkCaller, type WorkDeps } from "./work-server"

const PEOPLE = "crm_people"
/** One document every contact write touches in its counting transaction, so two at once are counted one after the other. */
const COUNT_GUARD = "connector_contact_writes"

export interface ContactDeps extends WorkDeps {
  store: CoreStore
  /** The CRM and the Lookup as this viewer may see them; `fresh` drops every cached list first. */
  contactViews: (viewer: VisibilityViewer, opts: { fresh: boolean }) => Promise<ContactViews & { warnings: string[] }>
  /** Every stored contact and link, read now and unfiltered. Only for the check before the first bookkeeper is added. */
  storedContacts: () => Promise<StoredContacts>
  cohorts: () => Promise<CohortLike[]>
  /** What the open-item counts are made from. */
  openSources: () => Promise<{ tasks: Task[]; clients: ClientRecord[]; leads: Lead[] }>
}

/** Every contact tool's first check, before anything is read: the founder's own sign-in, and not Slack. */
function founderOnly(caller: WorkCaller): void {
  notInSlack(caller)
  if (caller.actor !== "founder") throw new WorkRefused(`Only the founder's own sign-in reads or changes contacts here. ${NOTHING}`, "founder-only")
}

const unreadable = () => new WorkRefused(`Part of the CRM could not be read just now. Try again in a minute. ${NOTHING}`, "crm-unreadable")

/** A source whose failed read hides no contact, so a write may go on without it. */
const HIDES_NO_CONTACT = /^(ICP cohorts|Google Contacts arrivals|Contact form states) could not be read$/

/**
 * The CRM and the Lookup as the founder may see them. For a write, a list that could not be read refuses it: the
 * bookkeeper, a duplicate or a personal mark could be in what is missing.
 */
async function views(deps: ContactDeps, caller: WorkCaller, use: "read" | "search" | "write"): Promise<ContactViews & { partial: boolean }> {
  const { crm, lookup, warnings } = await deps.contactViews(viewerOf(caller), { fresh: use !== "search" })
  const partial = warnings.some((w) => !HIDES_NO_CONTACT.test(w))
  if (partial && use === "write") throw unreadable()
  return { crm, lookup, partial }
}

/** The contact an assistant may change, or the refusal. A personal one reads exactly as one that does not exist. */
function changeable(v: ContactViews, id: string, caller: WorkCaller): FoundContact {
  const found = findContact(v, id)
  if (!found || !mayUse(found.person, "edit", viewerOf(caller))) throw notFound()
  if (isProtected(v, protectedContacts(v), found.person)) throw bookkeeperRefusal(found.person.id)
  return found
}

const changedSince = (id: string) => new WorkRefused(`That contact has changed since you read it. Read it again, then decide. ${NOTHING}`, "changed", loggableId(id))

/** A record read straight from the store, not from a filtered view: the viewer filter, then an assistant's own rule. */
const usable = (person: Person, purpose: "read" | "edit", viewer: VisibilityViewer) => canSee(person, viewer) && mayUse(person, purpose, viewer)

/** Refuses an email another contact holds in the store: it stays theirs after it is taken off their record. */
async function emailFree(deps: ContactDeps, caller: WorkCaller, address: string, { own, bookkeeper }: { own?: string; bookkeeper?: boolean } = {}): Promise<void> {
  const holder = await deps.store.findPersonByEmail(address)
  if (holder && holder.id !== own) throw duplicateRefusal(usable(holder, "read", viewerOf(caller)) ? { person: holder, inLookup: isInLookup(holder) } : null, bookkeeper)
}

/** The stored record read once more, just before the write: the view took seconds to build. */
async function stillAsRead(deps: ContactDeps, caller: WorkCaller, { person, inLookup }: FoundContact): Promise<void> {
  if (person.read_only) return
  const now = await deps.store.getPerson(person.id)
  if (!now || now.merged_into || !usable(now, "edit", viewerOf(caller))) throw notFound()
  if (now.updated_at !== person.updated_at || isInLookup(now) !== inLookup) throw changedSince(person.id)
}

/**
 * The check for the bookkeeper's title once more, on the store itself, just before the first one is written: the view
 * took seconds to build. It comes after the count, which lets one add of a bookkeeper through at a time.
 */
async function noBookkeeperYet(deps: ContactDeps): Promise<void> {
  const stored = await deps.storedContacts().catch(() => null)
  if (!stored) throw unreadable()
  if (bookkeeperStored(stored)) throw bookkeeperHeld()
}

async function openItems(deps: ContactDeps, person: Person): Promise<OpenItems | null> {
  try {
    const from = await deps.openSources()
    return openItemsOf(person, { ...from, tasks: visibleTasks(from.tasks, { founder: true }) })
  } catch {
    console.error("[connector-434] a contact's open items could not be read")
    return null
  }
}

/**
 * One contact write with its ledger. The task is recorded first, in a transaction that counts this hour's ledger tasks:
 * every such transaction reads and writes COUNT_GUARD, so one that commits in between makes this one count again.
 * `alone`: refused while another contact is being added, so of two first bookkeepers at once only one is written.
 */
async function recorded<T extends { id: string }>(deps: ContactDeps, caller: WorkCaller, objective: string, about: string | undefined, reasonCode: string, write: () => Promise<T>, { alone = false } = {}): Promise<T> {
  const now = deps.now()
  const taskId = `connector-contact-${deps.newId()}`
  const event = `${PEOPLE}:${about ?? "new"}`
  const counted = deps.db.run(async (tx) => {
    // The switch once more: building the view took seconds, and a task that does not exist yet cannot be cancelled.
    const off = workAllowed(await deps.controls())
    if (off) throw off
    await tx.getDoc(REF_COUNTER_COLLECTION, COUNT_GUARD)
    const recent = await deps.recentTasks(hourBefore(now))
    if (writesInLastHour(recent, caller.actor, now) >= WRITES_PER_HOUR) throw writeLimit()
    if (alone && addInProgress(recent, now)) throw new WorkRefused(`Another contact is being added right now. Try again in a minute. ${NOTHING}`, "busy")
    if (objective === REMOVE_CONTACT_OBJECTIVE && removesInLastHour(recent, caller.actor, now) >= REMOVES_PER_HOUR) {
      throw new WorkRefused(`${REMOVES_PER_HOUR} contacts were removed in the last hour, the limit. ${NOTHING} The founder can move more in the admin, or wait.`, "remove-limit", about)
    }
    let task = newTask({ id: taskId, property: "434", objective, workflow: `${WORK_SKILL}/${objective.replace(/^connector-/, "")}`, budgetUsd: 0, lineage: { event }, requestedBy: caller.actor, now })
    const created = buildEntry(task, { kind: "task_created", actor: caller.actor, refs: { event } }, now)
    task = advance(task, created)
    const started = buildEntry(task, { kind: "run_started", actor: caller.actor }, now)
    tx.mergeDoc(REF_COUNTER_COLLECTION, COUNT_GUARD, { last: taskId, updated_at: now })
    tx.appendEntry(created)
    tx.appendEntry(started)
    tx.putTask(advance(task, started, "running"))
  })
  await counted.catch((e: unknown) => {
    if (e instanceof WorkRefused) throw e
    // Many writes at once, or the ledger could not be reached: without its record the write does not go ahead.
    console.error("[connector-434] a contact write could not be recorded:", e instanceof Error ? e.name : "unknown")
    throw new WorkRefused(`The CRM is busy. Try again in a minute. ${NOTHING}`, "busy", about)
  })
  /** Closes the task. A failure here changes nothing for the person: the write is made, and the sweep closes the task. */
  const close = (fields: { ok: true; id: string } | { ok: false; code: string }) =>
    step(deps.db, {
      taskId,
      at: deps.now(),
      decide: (task) => {
        const to = fields.ok ? ("done" as const) : ("failed" as const)
        return {
          fields: fields.ok
            ? { kind: "edit_applied", actor: caller.actor, refs: { record: `${PEOPLE}:${fields.id}` }, reasonCode }
            : { kind: "run_finished", actor: caller.actor, reasonCode: fields.code },
          // Stop all may have cancelled it in between; what happened is still written down.
          ...(canMove(task.state, to) ? { to } : {}),
        }
      },
    }).catch((e: unknown) => console.error("[connector-434] a contact write's ledger entry failed:", taskId, e instanceof Error ? e.name : "unknown"))
  try {
    const out = await write()
    await close({ ok: true, id: out.id })
    return out
  } catch (e) {
    const refused = asRefusal(e, about)
    await close({ ok: false, code: refused.code })
    throw refused
  }
}

/**
 * A service's error as a refusal in fixed words. Its own message can hold an email or a company's name, so it goes
 * neither to the assistant nor to the log. Anything unforeseen may have stopped between two writes, and says so.
 */
function asRefusal(e: unknown, record?: string): WorkRefused {
  if (e instanceof WorkRefused) return e
  const again = record ? "Read the contact again before you try anything else." : "Search for them with read_contact before you try anything else."
  if (e instanceof DuplicateError) return new WorkRefused(`Another contact already holds one of those emails. ${again}`, "duplicate", record)
  if (e instanceof CoreRuleError) {
    if (e.status === 502) return new WorkRefused("The contact was saved, but their company still shows only to the founder. He can add the link again in the admin.", "company-not-opened", record)
    if (e.code === "already_in_lookup" || e.code === "not_in_lookup" || e.code === "changed") return new WorkRefused(`Someone changed that contact at the same moment. ${again}`, "changed", record)
    return new WorkRefused(`The CRM's own rules refused that. ${again}`, "refused", record)
  }
  console.error("[connector-434] a contact write failed:", e instanceof Error ? e.name : "unknown", (e as { code?: unknown } | null)?.code ?? "")
  return new WorkRefused(`It stopped before it finished, so part of it may be done. ${again}`, "unfinished", record)
}

// ── read_contact ─────────────────────────────────────────────────────────────────────────────────────────────────

export type ReadContact = { contact: ContactRecord & { removed?: { at: string; reason: string } }; open: OpenItems | null; notice?: string } | { matched: number; contacts: ContactRow[]; notice?: string }

const PARTIAL = "Part of the CRM could not be read just now, so this may not be everything."

/**
 * read_contact: one contact by id, read fresh, with its revision and what is open for it; or a search of the CRM and the
 * Lookup. A search that finds one contact reads it whole. Works while Stop all is on, as the other reads do.
 */
export async function readContact(deps: ContactDeps, caller: WorkCaller, input: ReadContactInput): Promise<ReadContact> {
  founderOnly(caller)
  const c = checkReadContact(input)
  await versionGate(deps, caller, c.skillVersion, "contacts")
  const viewer = viewerOf(caller)
  let id: string
  if ("query" in c) {
    const v = await views(deps, caller, "search")
    const hits = searchContacts(v, c.query, viewer)
    if (hits.matched !== 1) return { ...hits, ...(v.partial ? { notice: PARTIAL } : {}) }
    id = hits.contacts[0].id
  } else id = c.id
  const v = await views(deps, caller, "read")
  const found = findContact(v, id)
  if (!found || !mayUse(found.person, "read", viewer)) throw notFound()
  const removed = found.inLookup ? lookupNote(found.person) : undefined
  return {
    contact: { ...contactRecord(v, found), ...(removed ? { removed } : {}) },
    open: await openItems(deps, found.person),
    ...(v.partial ? { notice: PARTIAL } : {}),
  }
}

// ── add_contact ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * add_contact: one business contact, at the contact stage, source `manual`, which grants no consent. The bookkeeper's
 * only while nobody holds that title, personal contacts and the Lookup included.
 */
export async function addContact(deps: ContactDeps, caller: WorkCaller, input: AddContactInput): Promise<{ id: string; added: true; name: string; company: string | null; notice?: string }> {
  founderOnly(caller)
  const c = checkAddContact(input)
  await gate(deps, caller, c.skillVersion, { floor: "contacts" })
  const viewer = viewerOf(caller)
  const v = await views(deps, caller, "write")
  const held = protectedContacts(v), bookkeeper = isBookkeeperTitle(c.title)
  if (bookkeeper && held.people.size) throw bookkeeperHeld()
  if (reachesProtected(held, { company: c.company, website: c.website, emails: c.email ? [c.email] : [] })) throw bookkeeperRefusal()

  const same = duplicatesOf(v, c, viewer)
  if (same.email) throw duplicateRefusal(same.email.usable ? same.email.found : null, bookkeeper)
  if (c.email) await emailFree(deps, caller, c.email, { bookkeeper })
  if (same.alike.length && !c.differentPerson) throw alikeRefusal(same.alike)

  // The company is decided before anything is written. With a site or a business address the arrival links it by that
  // domain, the CRM's own rule; a name alone, with a personal address or none, is linked after.
  const domain = c.website ?? domainFromEmail(c.email)
  if (domain && c.company && v.lookup.organizations.some((o) => o.domain === domain)) throw companyInLookup()
  const byName = c.company && !domain ? companyTarget(v, c.company) : null
  const cohorts = await deps.cohorts()

  return recorded(deps, caller, ADD_CONTACT_OBJECTIVE, undefined, "contact-added", async () => {
    if (bookkeeper) await noBookkeeperYet(deps)
    const at = deps.now()
    const { person, organization, activity, created } = await recordArrival(
      deps.store,
      {
        type: "note", source: "manual", occurred_at: at,
        contact: { name: c.name, email: c.email, phone: c.phone, title: c.title, company: c.company || undefined, website: c.website },
        summary: `Added by an assistant: ${c.assistant}`,
        created_by: caller.email, stage: "contact", roles: [], visibility: "business", relationship: "business", allowPrivate: false,
        // The founder's own add, typed by him: it opens a private company, as his add on the People page does.
        opensCompany: viewer.founder === true,
      },
      cohorts,
    )
    // From here the contact exists, so a later step that fails is said in the reply; it never hides that they were added.
    const notices: string[] = []
    const failed = (what: string, e: unknown) => console.error(`[connector-434] a contact was added, but ${what}:`, person.id, e instanceof Error ? e.name : "unknown")
    // As the admin's add by hand: already decided, so it never waits in the inbox.
    await deps.store.recordTriage({ id: activity.id, decision: "save", by: caller.email, at, person_id: person.id }).catch((e: unknown) => {
      failed("still waits in the inbox", e)
      notices.push("The contact was added, but still shows as waiting in the inbox.")
    })
    // Someone else added that address in the same moment, so this joined their contact instead of making one.
    if (!created) throw new WorkRefused(`Someone added a contact with that email at the same moment (id ${person.id}). ${bookkeeper ? "The founder finishes it in the admin." : "Read it, then change it with update_contact."}`, "duplicate", loggableId(person.id))
    let company = organization?.name ?? null
    if (byName) {
      try {
        await editPersonRecord(deps.store, { ...v.crm, people: [...v.crm.people, person] }, person.id, { links: [{ ...byName, role: "works_at", title: c.title }] }, { viewer, actor: caller.email, assistant: c.assistant, cohorts })
        company = v.crm.organizations.find((o) => o.id === byName.organization_id)?.name ?? c.company ?? null
      } catch (e) {
        failed("the company link did not finish", e)
        notices.push(`The contact was added, but linking the company did not finish. ${bookkeeper ? "The founder links it in the admin." : "Read the contact, then set the company with update_contact."}`)
      }
    }
    // The arrival links by web address, so a company known only by its name stays a second record.
    if (c.company && organization && companiesNamed(v, c.company).some((o) => !o.domain && o.id !== organization.id)) notices.push("The CRM also holds a company of that name with no website on file, so there are now two. Tell the founder.")
    const other = !!c.company && !!company && company.toLowerCase() !== c.company.toLowerCase()
    if (other) notices.push(`Linked to ${company}, the company the CRM holds for that name or web address.`)
    // The guard goes by the company they are linked to, so the name he gave is not covered until the record carries it.
    if (other && bookkeeper) notices.push(`Only ${company} is protected as the bookkeeper's company, not the name he gave. Tell the founder: he renames it in the admin.`)
    return { id: person.id, added: true as const, name: person.name, company, ...(notices.length ? { notice: notices.join(" ") } : {}) }
  }, { alone: bookkeeper })
}

// ── update_contact ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What an edit took away that the CRM still shows. A lead or client row with the same email is read in beside the stored
 * contact, so its phone or title comes back, and an email taken off can show as a contact of its own. Null: not known.
 */
async function stillShown(deps: ContactDeps, caller: WorkCaller, id: string, before: Person, c: { emails?: string[]; phones?: string[]; title?: string }): Promise<string[] | null> {
  const gone = (was: string[], now?: string[]) => (now ? was.filter((x) => !now.includes(x)) : [])
  const emails = gone(before.emails, c.emails), phones = gone(before.phones, c.phones), untitled = c.title === "" && !!before.title
  if (!emails.length && !phones.length && !untitled) return []
  try {
    const v = await views(deps, caller, "read")
    const now = findContact(v, id)?.person
    if (!now || v.partial) return null
    const viewer = viewerOf(caller)
    return [
      ...(v.crm.people.some((p) => mayUse(p, "read", viewer) && p.emails.some((e) => emails.includes(e))) ? ["an email"] : []),
      ...(now.phones.some((p) => phones.includes(p)) ? ["a phone"] : []),
      ...(untitled && now.title ? ["the title"] : []),
    ]
  } catch {
    return null
  }
}

/** update_contact: the five fields, on the contact exactly as it was last read. */
export async function updateContact(deps: ContactDeps, caller: WorkCaller, input: UpdateContactInput): Promise<{ id: string; changed: string[]; name: string; notice?: string }> {
  founderOnly(caller)
  const c = checkUpdateContact(input)
  await gate(deps, caller, c.skillVersion, { floor: "contacts" })
  const viewer = viewerOf(caller)
  const v = await views(deps, caller, "write")
  const found = changeable(v, c.id, caller)
  const { person } = found
  if (found.inLookup) throw new WorkRefused(`That contact was removed and is in the Lookup. Restore them first, with remove_contact, action restore. ${NOTHING}`, "in-lookup", loggableId(person.id))
  if (contactRevision(v, found) !== c.revision) throw changedSince(person.id)
  if (reachesProtected(protectedContacts(v), { company: c.company, website: c.website, emails: c.emails })) throw bookkeeperRefusal(person.id)

  for (const e of (c.emails ?? []).filter((x) => !person.emails.includes(x))) {
    const listed = duplicatesOf(v, { name: "", email: e }, viewer).email
    if (listed) throw duplicateRefusal(listed.usable ? listed.found : null)
    await emailFree(deps, caller, e, { own: person.id })
  }
  const { edit, fields } = contactEdit(v, person, c)
  if (!fields.length) return { id: person.id, changed: [], name: person.name, notice: "The contact already reads that way, so nothing was written." }
  const cohorts = await deps.cohorts()
  await stillAsRead(deps, caller, found)

  const done = await recorded(deps, caller, UPDATE_CONTACT_OBJECTIVE, loggableId(person.id), "contact-edited", async () => {
    const saved = await editPersonRecord(deps.store, v.crm, person.id, edit, { viewer, actor: caller.email, assistant: c.assistant, cohorts })
    return { id: saved.id, changed: fields, name: saved.name }
  })
  const linked = v.crm.organizations.find((o) => o.id === edit.links?.[0]?.organization_id)
  const left = await stillShown(deps, caller, done.id, person, c)
  const notices = [
    ...(done.id !== person.id ? ["They were read from an older list. The CRM now has its own copy, under this new id."] : []),
    ...(c.website && linked && !linked.domain ? ["That company has no website on file, and this did not add one."] : []),
    ...(left === null ? ["Whether everything you took off is gone could not be checked. Read the contact again."] : []),
    ...(left?.length ? [`Still showing after this, from an older lead or client record: ${left.join(", ")}. The founder changes that record in the admin.`] : []),
  ]
  return { ...done, ...(notices.length ? { notice: notices.join(" ") } : {}) }
}

// ── remove_contact ───────────────────────────────────────────────────────────────────────────────────────────────

export interface RemovedContact {
  id: string
  name: string
  action: ContactAction
  /** The contact was already there: nothing was written. */
  already: boolean
  open?: OpenItems | null
  note: string
}

/** remove_contact: into the Lookup, or back. Either way a repeat changes nothing and says so. */
export async function removeContact(deps: ContactDeps, caller: WorkCaller, input: RemoveContactInput): Promise<RemovedContact> {
  founderOnly(caller)
  const c = checkRemoveContact(input)
  await gate(deps, caller, c.skillVersion, { floor: "contacts" })
  const viewer = viewerOf(caller)
  const v = await views(deps, caller, "write")
  const found = changeable(v, c.id, caller)
  const { person } = found
  const who = { name: person.name, action: c.action }

  if (c.action === "restore") {
    if (!found.inLookup) return { id: person.id, ...who, already: true, note: "They are already in the CRM. Nothing was written." }
    await stillAsRead(deps, caller, found)
    return recorded(deps, caller, RESTORE_CONTACT_OBJECTIVE, loggableId(person.id), "contact-restored", async () => {
      await restoreFromLookup(deps.store, { kind: "person", id: person.id, actor: caller.email, viewer, via: "connector", assistant: c.assistant, now: deps.now })
      return { id: person.id, ...who, already: false, note: "They are back in the CRM as they were. An outreach sequence that stopped does not start again." }
    })
  }

  const open = await openItems(deps, person)
  if (found.inLookup) return { id: person.id, ...who, already: true, open, note: `They were already removed. Nothing was written. ${removedNote(open)}` }
  await stillAsRead(deps, caller, found)
  return recorded(deps, caller, REMOVE_CONTACT_OBJECTIVE, loggableId(person.id), "contact-removed", async () => {
    // One read from an old list has no record to mark: its stored copy is saved first, and the old row is left as it is.
    const stored = person.read_only ? await saveOldPerson(deps.store, v.crm, person, caller.email) : person
    await moveToLookup(deps.store, { kind: "person", id: stored.id, reason: "removed", via: "connector", actor: caller.email, viewer, assistant: c.assistant, now: deps.now })
    return { id: stored.id, ...who, already: false, open, note: removedNote(open) }
  })
}

/** The live stores. `publishedVersion` is the connector's served Chief of Staff version (app/api/434/mcp/route.ts). */
export async function liveContactDeps(publishedVersion: () => Promise<string | null>): Promise<ContactDeps> {
  const [work, { firestoreCoreStore }, { crmAndLookupFor }, { listIcpCohorts }, { getAllTasks, getClients }, { getLeads }, { invalidatePeople, listPeople }, { invalidateAffiliations, listAffiliations }] = await Promise.all([
    liveWorkDeps(publishedVersion), import("../core-model/firestore-store"), import("../core-model/cleanup-server"), import("../firestore-icp-cohorts"), import("../firestore-crm"), import("../firestore-leads"), import("../firestore-people"), import("../firestore-affiliations"),
  ])
  return {
    ...work,
    store: firestoreCoreStore,
    contactViews: crmAndLookupFor,
    storedContacts: async () => {
      invalidatePeople()
      invalidateAffiliations()
      const [people, affiliations] = await Promise.all([listPeople(), listAffiliations()])
      return { people, affiliations }
    },
    cohorts: () => listIcpCohorts().catch(() => []),
    openSources: async () => {
      const [tasks, clients, leads] = await Promise.all([getAllTasks(), getClients({ strict: true }), getLeads()])
      return { tasks, clients, leads }
    },
  }
}

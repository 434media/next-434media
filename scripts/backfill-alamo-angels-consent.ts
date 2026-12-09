/**
 * To do TSK-77: record the consent source "Alamo Angels paying member (membership agreement)" on every Alamo Angels
 * partner-list member, so they stay broadcast-eligible after review 2026-12-09 (M3) made a recorded consent source a
 * condition of every partner member's broadcast (lib/broadcast-recipients-plan.ts partnerMemberIntents).
 *
 *   npx tsx scripts/backfill-alamo-angels-consent.ts --env-dir ~/434 --production
 *   npx tsx scripts/backfill-alamo-angels-consent.ts --env-dir ~/434 --production --apply --actor <full admin email>
 *
 * - Members: `partner_list_members` with partnerSlug "alamo-angels", read through the module the broadcast reads with
 *   (lib/firestore-partner-list-members.ts). These are the contacts the recipient builder tags `partner:alamo-angels`.
 *   Leads copied from the roster (`leads`, source "partner") are 1:1 cold leads, never broadcast recipients, and are
 *   not touched.
 * - Never production by default: --production is required, for the dry run too, and the emulator is refused (the
 *   opt-out readers are the app's own, bound to production).
 * - Dry run by default: lists each member id it would change and the counts, never an address or a name. --apply
 *   writes, and needs --actor, a full admin on the roster (or an owner). consentBy and consentAt record who and when.
 * - Skips anyone Mailchimp reads unsubscribed or cleaned and anyone on the suppression list. Both are read as the
 *   broadcast reads them and fail closed: an incomplete Mailchimp map or an unreadable suppression list stops the run.
 * - Idempotent: a member that already has a consent source is never overwritten, and each write re-checks that inside
 *   a transaction, so a second run writes nothing.
 * - After writing it reads every member back and exits 1 unless each written one carries the source and is a broadcast
 *   intent.
 *
 * A production --apply runs only after this script's pull request is merged and deployed, on the coordinator's go.
 */
import {
  ALAMO_ANGELS_CONSENT,
  consentBackfillPatch,
  countActions,
  hasConsentSource,
  planConsentBackfill,
  type ConsentBackfillAction,
} from "../lib/broadcast-partner-consent"

const argv = process.argv.slice(2)
const flag = (name: string) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const APPLY = argv.includes("--apply")
const PRODUCTION = argv.includes("--production")
/** Far above any real roster; a read that reaches it may be truncated, so the run stops. */
const READ_LIMIT = 5000

async function loadEnv(dir: string) {
  const { createRequire } = await import("node:module")
  const fromNext = createRequire(createRequire(import.meta.url).resolve("next/package.json"))
  ;(fromNext("@next/env") as { loadEnvConfig: (dir: string, dev?: boolean, log?: unknown) => unknown }).loadEnvConfig(dir, false, {
    info: () => {},
    error: console.error,
  })
}

/** Whether the actor is a full admin, as requireFullAdmin decides: an owner, or one active roster record with a send-capable role. */
async function assertFullAdmin(actor: string, db: FirebaseFirestore.Firestore) {
  const { isOwnerEmail, decideRosterSignIn, SEND_CAPABLE_ROLES } = await import("../lib/auth")
  const lower = actor.trim().toLowerCase()
  if (isOwnerEmail(lower)) return
  const snap = await db.collection("crm_team_members").where("email", "==", lower).limit(2).get()
  const decision = decideRosterSignIn(snap.docs.map((d) => d.data()))
  if (!decision.authorized) throw new Error(`--actor ${lower} is not an admin (${decision.reason})`)
  if (!SEND_CAPABLE_ROLES.includes(decision.role)) throw new Error(`--actor ${lower} is ${decision.role}, not a full admin`)
}

async function main() {
  const envDir = flag("--env-dir")
  if (envDir) await loadEnv(envDir)
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("FIRESTORE_EMULATOR_HOST is set: this script reads Mailchimp and the suppression list through the app's production readers, so it runs against production only")
  }
  if (!PRODUCTION) throw new Error("pass --production to read production Firestore (never the default); add --apply --actor <email> to write")
  const actor = flag("--actor")?.trim().toLowerCase() ?? ""
  if (APPLY && !actor) throw new Error("--apply needs --actor <the full admin running this reviewed change>")

  // Imported after the environment is loaded: these read their settings from it.
  const { getDb, COLLECTIONS } = await import("../lib/firebase-admin")
  const { listPartnerListMembers } = await import("../lib/firestore-partner-list-members")
  const { getMailchimpSubscriberMap } = await import("../lib/mailchimp-analytics")
  const { getSuppressedEmails } = await import("../lib/firestore-suppression")
  const { mailchimpOptOuts, partnerMemberIntents } = await import("../lib/broadcast-recipients-plan")

  const db = getDb()
  const { partnerSlug, consentSource } = ALAMO_ANGELS_CONSENT
  if (APPLY) await assertFullAdmin(actor, db)

  console.log("target: PRODUCTION Firestore (default database)")
  console.log(APPLY ? `mode: APPLY as ${actor}` : "mode: dry run (nothing is written; add --apply --actor <full admin> to write)")
  console.log(`partner: ${partnerSlug}; consent source: "${consentSource}"`)

  const members = await listPartnerListMembers({ partnerSlug, limit: READ_LIMIT })
  if (members.length >= READ_LIMIT) throw new Error(`read ${members.length} members, the read limit: the roster may be truncated`)
  // The broadcast reads every partner's members in one call with its default cap; say if any of these fall outside it.
  const builderView = new Set((await listPartnerListMembers({})).map((m) => m.id))
  const outsideBuilder = members.filter((m) => !builderView.has(m.id)).length

  const mcMap = await getMailchimpSubscriberMap()
  if (!mcMap.audiences?.length) throw new Error("no Mailchimp audience was read: set the audience variables (--env-dir) so opt-outs can be checked")
  const optedOut = mailchimpOptOuts(mcMap)
  const suppressed = await getSuppressedEmails()
  console.log(`read: ${members.length} ${partnerSlug} members; Mailchimp audiences ${mcMap.audiences.map((a) => a.name).join(", ")} (${optedOut.size} opt-outs); ${suppressed.size} suppressed`)

  const rows = planConsentBackfill(members, { partnerSlug, consentSource, optedOut, suppressed })
  const counts = countActions(rows)
  const listed: ConsentBackfillAction[] = ["record", "other-source-kept", "skip-mailchimp-opt-out", "skip-suppressed", "skip-no-email"]
  for (const action of listed) for (const r of rows) if (r.action === action) console.log(`${action} ${r.id}`)
  console.log(`counts: ${JSON.stringify(counts)}`)
  if (outsideBuilder) console.log(`WARNING: ${outsideBuilder} of these members fall outside the broadcast's read of partner_list_members (its 1000 cap)`)

  if (!APPLY) {
    console.log(`dry run: ${counts.record} member(s) would get the consent source`)
    return
  }

  const at = new Date().toISOString()
  const patch = consentBackfillPatch(consentSource, actor, at)
  const written: string[] = []
  const notWritten: string[] = []
  for (const r of rows) {
    if (r.action !== "record") continue
    const ref = db.collection(COLLECTIONS.PARTNER_LIST_MEMBERS).doc(r.id)
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      if (!snap.exists) return "gone"
      const d = snap.data() ?? {}
      if ((d.partnerSlug || "") !== partnerSlug) return "partner changed"
      if (hasConsentSource(d.consentSource)) return "already has a consent source"
      tx.update(ref, patch)
      return "written"
    })
    if (outcome === "written") written.push(r.id)
    else notWritten.push(`${r.id} (${outcome})`)
  }
  for (const n of notWritten) console.log(`not written ${n}`)

  // Read back through the reader the broadcast uses.
  const back = new Map((await listPartnerListMembers({ partnerSlug, limit: READ_LIMIT })).map((m) => [m.id, m]))
  const wrong = written.filter((id) => {
    const m = back.get(id)
    return !m || m.consentSource !== patch.consentSource || m.consentBy !== actor || m.consentAt !== at
  })
  const intents = partnerMemberIntents(written.map((id) => back.get(id)!).filter(Boolean)).intents.length
  console.log(`applied: wrote ${written.length} at ${at} as ${actor}; not written ${notWritten.length}; read back ${written.length - wrong.length} correct, ${intents} broadcast intents`)
  if (wrong.length || intents !== written.length) {
    for (const id of wrong) console.log(`MISMATCH ${id}`)
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 1
})

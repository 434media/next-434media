import { type NextRequest } from "next/server"
import { runCronJob } from "@/lib/cron-auth"
import { runAutoSync } from "@/lib/mailchimp-autosync"
import { recordMailchimpOptOut, suppressionsAwaitingMailchimpOptOut } from "@/lib/firestore-suppression"
import {
  UNSUBSCRIBE_LINK_REASON,
  optOutSettled,
  syncOptOuts,
  writeOptOutToMailchimp,
  type OptOutSyncResult,
} from "@/lib/mailchimp-opt-out"
import { pushRunStatus } from "@/lib/mailchimp-push-plan"

export const runtime = "nodejs"
export const maxDuration = 300

// Firestore → Mailchimp auto-sync (Phase 2 of the alignment plan). The mirror of
// the daily Mailchimp → Firestore `mailchimp-sync` cron; runs hourly.
//
// LIVE. Each run upserts consent-bearing contacts that are new or changed since
// the last successful push, and once a day all of them, stopping at a time budget
// well inside maxDuration (lib/mailchimp-push-plan.ts). Safe to repeat: pushMembersToMailchimp sends
// update_existing:false and tags existing members through their tags' segments, so an existing member's status is
// never changed (no resurrection of opt-outs, and no pending member turned subscribed before they confirm). A new
// address is created "pending", so Mailchimp sends its double opt-in confirmation (review 2026-12-09, M2;
// lib/mailchimp-autosync.ts).
//
// An address Mailchimp permanently deleted, or judged fake or invalid, is recorded on its first refusal and skipped
// from then on, the daily full pass included (lib/firestore-mailchimp-removed.ts). An address Mailchimp refuses as in a
// compliance state (unsubscribed, bounced, compliance review) is suppressed (email_suppression) and skipped. A member refused for a stale
// Source value (434Media, Website) is sent again with Source set to 434MEDIA (staleSourceFix). A merge-field refusal is logged with the field
// Mailchimp names, never the address.
//
// After the push, each unsubscribe-link opt-out that Mailchimp does not have yet is written there (syncOptOuts,
// lib/mailchimp-opt-out.ts), within a 45-second budget (the push itself stops at 180 s): the backfill of the 2026-06-02 to 2026-12-15 gap, then a
// retry for any that fails at click time. It only ever sets a member to unsubscribed, and never one who confirmed a
// subscription after the opt-out (optedInAfter).
//
// Preview without writing: GET this route with `?dryRun=1` and the header
// `Authorization: Bearer <CRON_SECRET>` (the `?secret=` form was removed in 2b fix 11).
export async function GET(request: NextRequest) {
  return runCronJob("mailchimp-push", request, async () => {
    const dryRun = request.nextUrl.searchParams.get("dryRun") === "1"
    const result = await runAutoSync({ dryRun })
    let optOuts: OptOutSyncResult | null = null
    try {
      optOuts = await syncOptOuts(
        {
          pending: () => suppressionsAwaitingMailchimpOptOut(UNSUBSCRIBE_LINK_REASON, optOutSettled),
          write: (email, since) => writeOptOutToMailchimp(email, fetch, { unlessOptedInAfter: since }),
          record: recordMailchimpOptOut,
        },
        { dryRun, budgetMs: 45_000 },
      )
    } catch (err) {
      console.error("[mailchimp-push] opt-out sync failed:", err instanceof Error ? err.name : "unknown")
    }
    const optOutNote = !optOuts
      ? " — opt-outs: not read"
      : optOuts.pending === 0
        ? ""
        : dryRun
          ? ` — ${optOuts.pending} opt-outs would be written to Mailchimp`
          : ` — opt-outs: ${optOuts.settled} settled in Mailchimp, ${optOuts.failed} to retry` +
            (optOuts.deferred ? `, ${optOuts.deferred} left for the next run` : "")
    const verb = result.dryRun ? "would sync" : "synced"
    return {
      message:
        `[${result.dryRun ? "dry-run" : "live"}${result.fullPass ? ", full pass" : ""}] ` +
        `${result.pending} of ${result.uniqueContacts} unique contacts ${verb} ` +
        `(${result.included} included / ${result.skipped} skipped, ${result.groups.length} tag-groups` +
        (result.excludedSuppressed ? `, ${result.excludedSuppressed} skipped as suppressed` : "") +
        (result.excludedRemoved ? `, ${result.excludedRemoved} skipped as permanently deleted or invalid in Mailchimp` : "") +
        `)` +
        (result.push
          ? ` — ${result.push.newMembers} new, ${result.push.updatedMembers} updated, ${result.push.errors} errors` +
            (result.push.deferred ? `, ${result.push.deferred} left for the next run` : "") +
            (result.push.markedRemoved ? `, ${result.push.markedRemoved} marked permanently deleted` : "") +
            (result.push.markedInvalid ? `, ${result.push.markedInvalid} marked invalid` : "") +
            (result.push.markedSuppressed ? `, ${result.push.markedSuppressed} suppressed as unsubscribed, bounced or under compliance review in Mailchimp` : "") +
            (result.push.sourceFixed ? `, ${result.push.sourceFixed} stale Source values set to 434MEDIA` : "") +
            (result.push.errorReasons.length
              ? ` — errors: ${result.push.errorReasons.map((r) => `${r.code}${r.field ? ` [${r.field}]` : ""} ×${r.count} ("${r.sample}")`).join("; ")}`
              : "")
          : "") +
        optOutNote,
      detail: { ...(result as unknown as Record<string, unknown>), optOuts },
      status: pushRunStatus(result.push, optOuts),
    }
  })
}

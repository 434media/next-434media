/**
 * One prospecting candidate's approval, decided on what the server reads (M11, 2026-12-09 review).
 *
 * The request body names the candidate; it is never the record. Its score, email and both countries the US gate
 * reads are ignored: the person is re-read from Apollo by id, the score is recomputed from that record, and the
 * country the lead is stamped with comes only from it. A tampered request can therefore neither stamp a non-US person
 * "United States" (the lock would then protect the wrong value) nor approve a hard-excluded one. Cold outbound is
 * US-only (master 5.3); the allow-list is `isColdOutreachAllowed` in ./scorer.ts and fails closed.
 *
 * The re-read is one Apollo enrichment credit per candidate, as the reveal already was for every candidate the
 * search returned without an email. A row revealed earlier in the tray is read again rather than trusted.
 *
 * Pure apart from its injected dependencies, so the forged-body case is tested offline
 * (lib/__tests__/cold-status-invariant.test.ts).
 */
import type { ApolloPerson } from "./apollo"
import { coldOutreachJurisdiction } from "./scorer"

export interface ApprovalCandidateInput {
  /** The Apollo person id from the request. The only field of the body this function uses. */
  personId: string
}

export interface ApprovalDeps {
  /** Re-reads the person from Apollo by id (People Enrichment). Null when Apollo has no match. */
  readPerson(personId: string): Promise<ApolloPerson | null>
  /** The ICP fit of the server-read person: 0–100, or -1 when hard-excluded. */
  score(person: ApolloPerson): number | Promise<number>
}

export type ApprovalDecision =
  | {
      kind: "capture"
      person: ApolloPerson
      email: string
      /** ISO alpha-2, from the server-read record only. */
      country: string
      score: number
    }
  | { kind: "skip"; reason: string; email: string | null }

/** Decide one candidate. Throws only what `readPerson` throws (budget, Apollo errors); the caller maps those. */
export async function decideApproval(input: ApprovalCandidateInput, deps: ApprovalDeps): Promise<ApprovalDecision> {
  const personId = typeof input.personId === "string" ? input.personId.trim() : ""
  if (!personId) return { kind: "skip", reason: "No Apollo person id: the contact can't be read to confirm it.", email: null }

  const person = await deps.readPerson(personId)
  if (!person) return { kind: "skip", reason: "Apollo has no record for this contact, so it can't be confirmed.", email: null }

  const email = (person.email ?? "").trim().toLowerCase() || null

  const score = await deps.score(person)
  if (score === -1) return { kind: "skip", reason: "Excluded by ICP filter", email }

  if (!email) {
    return { kind: "skip", reason: "No email found for this contact (Apollo returned no match on reveal)", email: null }
  }

  // Strict, on the server-read record: a blank or unreadable country is blocked.
  const confirmed = coldOutreachJurisdiction(person)
  if (!confirmed.allowed || !confirmed.country) {
    return { kind: "skip", reason: `Excluded: ${confirmed.reason}`, email }
  }

  return { kind: "capture", person, email, country: confirmed.country, score }
}

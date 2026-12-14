// Stub for the red run: the signatures only.
import type { AgentTask, LedgerEntry } from "./ledger"
import type { StoredApproval } from "./review"
import type { StoredExamReport } from "./exam-reports"
export const SCOUT_SKILL = "skill-scout"
export const LOG_WINDOW_DAYS = 28
export const FAILURE_REPEATS = 3
export const MAX_OPEN_PROPOSALS = 5
export const HELD_SKILLS: Record<string, string> = {}
export interface ScoutInput { now: string; skills: { name: string; owner: string | null; examSuites: number }[]; tasks: AgentTask[]; entries: LedgerEntry[]; approvals: StoredApproval[]; exams: StoredExamReport[]; pins: Record<string, string | null>; openProposals?: number }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function planScout(_i: ScoutInput): any { return { propose: [], waiting: [], gathering: [], held: [] } }
export const scoutLine = (_p: unknown) => ""
export const skillOf = (_w: string) => ""

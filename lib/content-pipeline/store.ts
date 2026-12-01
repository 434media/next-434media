import type { Placement, RequestKind, SeriesKey } from "./series"
import type { MediaCandidate } from "./sources"
import type { ModelCall, RankedPhoto, SubjectBox } from "./model"
import type { PipelineMedia } from "@/components/crm/types"

/**
 * Durable pipeline work, so a Generate request survives interruptions without anyone asking again. A JOB is one
 * request ("5 News posts"); it researches once and opens one DRAFT per story (an ICYMI roundup is one draft with six
 * frames). Each draft moves through its steps under a lease; the run that started the job and the scheduled check
 * (app/api/cron/content-pipeline) pick up anything due. Every external effect is keyed so a resumed step returns the
 * earlier result instead of repeating it: Canva designs by draft/version/frame, content posts by draft/version.
 * Moved from the pilot's Slack MCU skill (lib/slack/mcu/store.ts at b36e7be); the Slack thread is replaced by the
 * Admin board. The Firestore implementation is lib/firestore-content-pipeline.ts.
 */
export interface RequestRef { actorEmail: string; actorName: string }

export type JobStatus = "researching" | "drafting" | "done" | "held" | "failed"
export interface McuJob {
  id: string
  /** The property generated for (properties.ts id, e.g. "milcity"). Older jobs have none and were MilCityUSA. */
  property?: string
  kind: RequestKind
  count: number
  topic?: string
  placement: Placement
  request: RequestRef
  status: JobStatus
  drafts: string[]
  note?: string
  /** Set when the "N drafts ready" alert went out, so it goes out once. */
  notifiedAt?: string
  /** The "no new content" card in Review (a crm_content_posts id) when the job found nothing usable. */
  noContentPostId?: string
  /**
   * Set when the stories come with their own photo (Human+, later): research then doesn't confirm a photo before a
   * story is chosen (photo first, worker.ts confirmPhoto).
   */
  skipPhotoFirst?: true
  /**
   * Photo first in progress (worker.ts photoFirstStep), saved after every check so each check is its own step:
   * candidates still to check, those kept (photo confirmed, or unchecked once the checks ran out), why others were
   * passed over, checks left, research passes run, what research tried, and the model calls so far (copied onto the
   * drafts). Cleared when the drafts open.
   */
  photoFirst?: { pending: Story[]; kept: Story[]; dropped: string[]; left: number; passes: number; tried: string[]; triedUrls: string[]; calls: ModelCall[] }
  /** Who confirmed "no new content", and when (the card's close action). */
  closedAt?: string
  closedBy?: string
  createdAt: string
  updatedAt?: string
}

export interface Story {
  title: string
  primaryUrl: string
  publisher: string
  /** Research's one line on why the story fits the brand (the morning story list shows it, story-list.ts). */
  why?: string
  publishedAt?: string
  /**
   * News dated by an outlet's report (founder, 2026-10-18): the report's date, which the card prints. The outlet is
   * never cited; its URL is kept for the reviewer only (reviewNotes), never on the post's links.
   */
  reportedAt?: string
  datedBy?: { url: string; publishedAt: string }
  /**
   * How a Breaking story was shown to be fresh (founder, 2026-10-18): by the official page's exact time, or by a news
   * outlet's timed report of the same event (datedBy). byline: a date-only byline, kept only as a cross-check.
   */
  fresh?: { at: string; how: "official" | "report"; byline?: string; bylineToday?: boolean }
  /** Primary pages that refused the fetch and were read through the search tool's extracted text instead. */
  readViaSearch?: string[]
  /** Sourced one-sentence "what changed, its consequence, why now" — Breaking only. */
  whyNow?: string
  sourceText: string
  sourceTitle: string
  /** Pages that fill what the primary source leaves out (for DT101, the maker and its headquarters); their text follows the primary's in sourceText. */
  supporting?: { url: string; title: string }[]
  /**
   * For ICYMI: the published posts this roundup covers, in order (while the draft is choosing, every candidate). media:
   * the photo the post recorded when the pipeline wrote it (pipeline_media), never read from its editable links. card:
   * the post's own exported card (its first staged image asset), reused as the story's slide exactly as posted.
   */
  roundup?: RoundupItem[]
  /**
   * Photo first (plan v10, Phase 1 direction 6): the licensed photo of the subject research confirmed before the story
   * was chosen, with where the vision pick saw the subject and the crop that passed for the job's placement. The media
   * step places it on the story's card rather than searching again, unless it has to be avoided (an artwork defect).
   */
  photo?: CheckedPhoto
  /**
   * Fact extraction (plan v10, Phase 1 direction 3): the story's facts, read once before writing, each with the exact
   * source sentence it came from and found again in sourceText by the server (worker.ts sourcedFacts). The writer writes
   * from these, not from the page's prose; the checks on the written copy still run against sourceText.
   */
  facts?: SourcedFact[]
}
export interface SourcedFact { fact: string; quote: string }
export interface CheckedPhoto { candidate: MediaCandidate; ranked: RankedPhoto; crop: CropBox; placement: Placement; subject: string }
export interface RoundupItem { postId: string; title: string; caption: string; publishedUrl?: string; publishedAt?: string; media?: PipelineMedia; card?: { url: string; sha256?: string }
}
export interface FrameCopy { series: SeriesKey; fields: Record<string, string>; mediaQuery?: string }
export interface ChosenMedia extends Pick<MediaCandidate, "url" | "pageUrl" | "license" | "creator" | "credit" | "usGovernment" | "date" | "rightsNote"> { title: string; note?: string; /** Zoom applied before the Canva fill, as fractions of the photo. */ crop?: CropBox; /** Where the pick saw the subject, and the photo's size: lets the crop be computed again (the label refit). */ subject?: { box: SubjectBox; core?: SubjectBox; context: boolean; width: number; height: number } }
export interface FrameDesign { templateId: string; designId: string; editUrl: string; viewUrl: string; previewUrls: string[] }

/**
 * posting: the review step passed and the draft is being written to the board as a content post. choosing: an ICYMI
 * roundup with more stories than it takes waits for the requester to choose them in the Admin (chooseRoundup).
 */
export type DraftStatus = "queued" | "writing" | "media" | "designing" | "reviewing" | "posting" | "in_review" | "held" | "failed" | "choosing"
export interface McuDraft {
  id: string
  jobId: string
  kind: RequestKind
  placement: Placement
  request: RequestRef
  status: DraftStatus
  version: number
  /** The requester's optional Generate instruction, copied from the job; the writer gets it as proactive direction. */
  direction?: string
  story: Story
  frames: FrameCopy[]
  caption?: string
  media: (ChosenMedia | null)[]
  designs: FrameDesign[]
  qa: string[]
  notices: string[]
  /** Subjects the skill replaced on its own because the source could not support the post. */
  rejected?: string[]
  autoReplaced?: number
  /** Photo first for a replacement subject in progress (worker.ts replaceStep): candidates to check, checks left, why the draft is being replaced, and why candidates were passed over. */
  replacing?: { pending: Story[]; left: number; reason: string; dropped: string[]; rejected: string[] }
  /** Photos the artwork check turned down for this draft (item pages); the media step skips them. */
  avoidMedia?: string[]
  /** How many times the artwork check sent the draft back for a different photo. */
  mediaRetries?: number
  /** How many times the photo was re-zoomed and filled again because the card's image label crossed the subject (at most once). */
  labelRefit?: number
  holdReason?: string
  /**
   * Human+ (plan v11 Step 2): the person chose this story by its reference link, so a writer hold is reported back to
   * them as it is and never answered by researching a replacement subject (sourceHold).
   */
  fixedStory?: boolean
  /** Style problems left after the rewrites (plan v9: not a hold); the review notes list them for a fix in Canva. */
  copyNotes?: string[]
  /** An ICYMI roundup's size, and who chose its stories when more qualified than it takes. */
  choice?: { min: number; max: number; chosenBy?: string; chosenAt?: string; taskId?: string; closedBy?: string; closedAt?: string; closedReason?: string }
  error?: string
  /** The content post on the Admin board (crm_content_posts) this draft became. */
  postId?: string
  /** Every model call as served, for the routing evidence and the quality gate. */
  calls?: (ModelCall & { at: string })[]
  history: { at: string; event: string }[]
  createdAt: string
  updatedAt: string
}

export interface McuStore {
  /**
   * Opens a job once per id (a repeated request returns the existing job). With a limit (Generate's, generate-limit.ts),
   * the requester's running batches and starts in the last hour are checked in the same transaction that opens it,
   * so two presses at once cannot both pass; refused carries the reason and nothing is written.
   */
  createJob(job: McuJob, limit?: { nowMs: number; values?: import("./generate-limit").GenerateLimit }): Promise<{ created: boolean; job: McuJob; refused?: string }>
  getJob(id: string): Promise<McuJob | null>
  saveJob(job: McuJob): Promise<void>
  createDraft(draft: McuDraft): Promise<void>
  getDraft(id: string): Promise<McuDraft | null>
  saveDraft(draft: McuDraft): Promise<void>
  /** Take the lease on a due job or draft: the attempt number, or 0 when it is not due or another run holds it. The claim
   * takes a fresh lease token; until release or backoff, this store writes the item only while it still holds that token
   * (LeaseLost otherwise). */
  claim(kind: "job" | "draft", id: string, nowMs: number, leaseMs: number): Promise<number>
  release(kind: "job" | "draft", id: string, due: boolean): Promise<void>
  /** After a failed step: keep the attempt count and hold the lease until untilMs, so the retry waits. */
  backoff(kind: "job" | "draft", id: string, untilMs: number): Promise<void>
  /** Ids with work to do whose lease is free, oldest first. */
  due(nowMs: number, limit: number): Promise<{ kind: "job" | "draft"; id: string }[]>
  /**
   * The highest draft number already used under a prefix (MCU-NEWS-20261016-), here or by the pilot, so new drafts
   * (MCU-NEWS-20261016-01, -02, …) never repeat an id that already names a design or a post.
   */
  highestDraftNumber(prefix: string): Promise<number>
  /**
   * Stories of drafts opened since sinceIso, by any job: the repeat-story check before they reach the board. Gate
   * round 1 (2026-10-17) drafted Anduril's Steelfin in two concurrent jobs and the Army's NGC2 awards twice in one.
   */
  recentStories(sinceIso: string): Promise<{ draftId: string; jobId: string; title: string; primaryUrl: string }[]>
  /** Ids of ICYMI drafts waiting for the requester's choice, so a new roundup can close them. */
  choosingDrafts(): Promise<string[]>
}

/**
 * A step that ran past its lease while another run claimed the item (security log CP-5). Each claim carries a fresh
 * lease token, and the store refuses a write whose token is no longer the item's, so the earlier run stops at its next
 * save instead of overwriting the later one. The worker drops the step quietly: the run holding the lease carries on.
 */
export class LeaseLost extends Error {
  constructor(readonly kind: "job" | "draft", readonly id: string) { super(`lease on ${kind} ${id} was taken by another run`); this.name = "LeaseLost" }
}
export const isLeaseLost = (e: unknown): e is LeaseLost => e instanceof LeaseLost || (e as { name?: string } | null)?.name === "LeaseLost"

export const WORKING: readonly DraftStatus[] = ["queued", "writing", "media", "designing", "reviewing", "posting"]

/** Attempts per job or draft before it is closed with a notice instead of retried forever. */
export const MAX_ATTEMPTS = 4
/** A crop as fractions (0–1) of the photo, from its top-left corner (lib/canva-create.ts CropBox). */
export interface CropBox { x: number; y: number; width: number; height: number }

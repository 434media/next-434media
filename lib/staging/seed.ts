import { createHash } from "node:crypto"
import { STAGING_PROJECT_ID } from "../preview-auth"
import { draftApproval } from "../send-approval"
import { AGENT_LEDGER_COLLECTION, AGENT_TASKS_COLLECTION, advance, buildEntry, newTask } from "../agent/ledger"
import { CRM_COLLECTIONS } from "../../types/crm-types"
import { ICP_BASE_DOC } from "../firestore-icp-base"

/**
 * Made-up records for the staging store, c434-staging, so a preview's admin has something to show: content posts (one
 * of them a video post), leads, contacts, two roster members, one website arrival with an agent's reply draft waiting
 * for a decision, so the People Inbox shows its "Draft ready" drawer, and one task with a reply draft saved through the
 * 434 connector, so To do shows its draft-on-task row. Nothing here is a real person, company or post:
 * every address is on example.com (RFC 2606), every phone a 555 number, and every company invented.
 *
 * Writes go to c434-staging and nowhere else: `writeStagingSeed` refuses any other project before it touches the
 * database, whoever calls it (the preview-only route app/api/admin/staging/seed, or scripts/staging/seed.ts).
 *
 * Idempotent: fixed document ids starting `seed-` (the email claims excepted, whose ids are the address's hash, as
 * lib/firestore-people.ts makes them), each marked `seed: "staging-seed"`, so a second run overwrites the first.
 */

export const SEED_MARK = "staging-seed"

export interface SeedDoc {
  collection: string
  id: string
  data: Record<string, unknown>
}

/** Refuses every project but the staging store. */
export function assertStagingProject(projectId: string | undefined | null): void {
  if (projectId !== STAGING_PROJECT_ID) {
    throw new Error(`Staging seed refused: target project is ${projectId ? `"${projectId}"` : "unset"}, not ${STAGING_PROJECT_ID}`)
  }
}

function claimId(email: string): string {
  return createHash("sha256").update(email).digest("hex")
}

/**
 * The seed records. `origin` is the deployment the video is served from (the site's own public hero clip), so the
 * video post plays on that preview; `now` fixes the dates for a test.
 */
export function buildStagingSeed(opts: { origin: string; now?: Date; assignee?: string }): SeedDoc[] {
  const now = opts.now ?? new Date()
  const iso = now.toISOString()
  const day = (offset: number) => new Date(now.getTime() + offset * 86_400_000).toISOString().slice(0, 10)
  const origin = opts.origin.replace(/\/+$/, "")
  const base = { seed: SEED_MARK, created_at: iso, updated_at: iso }

  const post = (id: string, fields: Record<string, unknown>): SeedDoc => ({
    collection: "crm_content_posts",
    id,
    data: {
      ...base,
      user: "Staging Tester",
      date_created: day(-3),
      links: [],
      tags: "staging, made-up",
      social_platforms: ["instagram"],
      ...fields,
    },
  })

  const posts: SeedDoc[] = [
    post("seed-post-video", {
      title: "[Staging] Training day recap (video)",
      platform: "DEVSA",
      status: "needs_approval",
      date_to_post: day(2),
      social_copy: "Made-up copy for a staging video post. Nothing here is real.",
      social_platforms: ["instagram", "tiktok"],
      assets: [
        { url: `${origin}/hero/hero-720p.mp4`, kind: "video", aspectRatio: "16:9", source: "upload", platforms: ["instagram", "tiktok"] },
      ],
    }),
    post("seed-post-draft", {
      title: "[Staging] Community meetup announcement",
      platform: "Digital Canvas",
      status: "to_do",
      social_copy: "Made-up draft copy for staging.",
      assets: [],
    }),
    post("seed-post-scheduled", {
      title: "[Staging] Weekly roundup",
      platform: "434 Media",
      status: "scheduled",
      date_to_post: day(5),
      social_copy: "Made-up scheduled copy for staging.",
      social_platforms: ["instagram", "facebook"],
      assets: [],
    }),
    post("seed-post-posted", {
      title: "[Staging] Last week's highlight",
      platform: "TXMX Boxing",
      status: "posted",
      date_to_post: day(-2),
      posted_at: new Date(now.getTime() - 2 * 86_400_000).toISOString(),
      social_copy: "Made-up posted copy for staging.",
      assets: [],
    }),
  ]

  // Leads are warm or inbound only (manual, web, event): a cold source would put them behind the jurisdiction gate,
  // which is not what a preview is for. All US, so no gate refuses them either.
  const lead = (id: string, fields: Record<string, unknown>): SeedDoc => ({
    collection: "leads",
    id,
    data: { ...base, country: "US", location: "San Antonio, TX", score: 50, priority: "medium", status: "new", tags: ["staging"], ...fields },
  })
  const leads: SeedDoc[] = [
    lead("seed-lead-1", { name: "Avery Example", company: "Example Riverworks", title: "Marketing Director", email: "avery@example.com", source: "manual", industry: "Manufacturing" }),
    lead("seed-lead-2", { name: "Jordan Sample", company: "Sample Health Partners", title: "Communications Lead", email: "jordan@example.com", source: "web", industry: "Healthcare", status: "contacted", priority: "high", score: 72 }),
    lead("seed-lead-3", { name: "Riley Placeholder", company: "Placeholder Events Co", title: "Founder", email: "riley@example.com", source: "event", industry: "Events", priority: "low", score: 31 }),
  ]

  // Contacts (the core model's People) with their one-person-per-email claims, as lib/firestore-people.ts writes them.
  const person = (id: string, name: string, email: string, fields: Record<string, unknown>): SeedDoc[] => [
    {
      collection: "crm_people",
      id,
      data: { ...base, name, emails: [email], phones: ["210-555-0100"], lifecycle_stage: "contact", roles: [], source: "manual", country: "US", relationship: "business", visibility: "business", ...fields },
    },
    { collection: "crm_person_emails", id: claimId(email), data: { email, person_id: id, at: iso, seed: SEED_MARK } },
  ]
  const people: SeedDoc[] = [
    ...person("seed-person-1", "Casey Example", "casey@example.com", { title: "Producer", roles: ["vendor"] }),
    ...person("seed-person-2", "Morgan Sample", "morgan@example.com", { title: "Program Manager", roles: ["partner"], lifecycle_stage: "lead" }),
    ...person("seed-person-3", "Taylor Placeholder", "taylor@example.com", { title: "Director", roles: ["client"], lifecycle_stage: "customer" }),
  ]

  // Two roster members with the narrow roles, so the team settings show something. They hold example.com addresses,
  // which no one can verify, so they can never sign in; staging admins are STAGING_ADMIN_OWNER_EMAILS.
  const member = (id: string, name: string, email: string, role: string): SeedDoc => ({
    collection: "crm_team_members",
    id,
    data: { seed: SEED_MARK, name, email, role, isActive: true, created_at: iso },
  })
  const team: SeedDoc[] = [
    member("seed-member-1", "Sam Example", "sam@example.com", "crm_only"),
    member("seed-member-2", "Drew Sample", "drew@example.com", "intern"),
  ]

  return [...posts, ...leads, ...people, ...team, ...draftWaiting(iso), ...savedDraftTasks(iso, day(2), opts.assignee?.trim() || "Founder"), ...frozenTrip(iso), icpBase(iso)]
}

/**
 * One made-up open task with a reply draft saved through the 434 connector's `save_draft` (Polí slice 2), so To do on
 * a preview shows its draft-on-task row and drawer. It is assigned to the person who runs the seed (the route passes
 * their roster name), so it shows under the Tasks page's default filter, as a task their assistant made would. The
 * actor is "founder", as the connector records the founder; the founder's To do lists founder-saved drafts.
 */
function savedDraftTasks(iso: string, due: string, assignee: string): SeedDoc[] {
  const subject = "Re: [Staging] Load-in time for Thursday"
  const body = "Hi Casey,\n\nThursday at 2 PM works for load-in. We'll have two crew on site.\n\nSent by Polí🧸"
  // A search in the person's own Gmail for the made-up subject: Open in Gmail goes somewhere harmless.
  const thread = "https://mail.google.com/mail/u/0/#search/%5BStaging%5D"
  const hash = createHash("sha256").update(`${subject}\n\n${body}`).digest("hex")
  const sentSubject = "Re: [Staging] Venue walkthrough"
  const sentBody = "Hi Morgan,\n\nFriday at 10 AM works for the walkthrough.\n\nSent by Polí🧸"
  const sentHash = createHash("sha256").update(`${sentSubject}\n\n${sentBody}`).digest("hex")
  return [{
    collection: "crm_tasks",
    id: "seed-task-saved-draft",
    data: {
      seed: SEED_MARK,
      ref: "TSK-9001",
      title: "[Staging] Reply to Casey Example about load-in",
      description: "A made-up task with a saved reply draft, for the To do preview.",
      assigned_to: assignee,
      assigned_by: assignee,
      status: "not_started",
      priority: "medium",
      due_date: due,
      source: "connector",
      connector: { by: "founder", skill_version: "chief-of-staff@1.4.0" },
      reply_draft: { subject, body, skill_version: "chief-of-staff@1.4.0", thread_url: thread, by: "founder", saved_at: iso, hash },
      created_at: iso,
      updated_at: iso,
    },
  }, {
    // A task whose reply was sent on the person's instruction and logged (log_sent_email): completed, with its Sent mark.
    collection: "crm_tasks",
    id: "seed-task-sent-reply",
    data: {
      seed: SEED_MARK,
      ref: "TSK-9002",
      title: "[Staging] Reply to Morgan Sample about the walkthrough",
      description: "A made-up task whose reply was sent from Gmail on instruction and logged, for the preview.",
      assigned_to: assignee,
      assigned_by: assignee,
      status: "completed",
      completed_date: iso,
      priority: "medium",
      due_date: due,
      source: "connector",
      connector: { by: "founder", skill_version: "chief-of-staff@1.4.0" },
      reply_draft: { subject: sentSubject, body: sentBody, skill_version: "chief-of-staff@1.4.0", thread_url: thread, by: "founder", saved_at: iso, hash: sentHash },
      sent: { at: iso, by: "founder", activity: "seed-message-sent-reply", to: ["morgan@example.com"], subject: sentSubject, hash: sentHash, message_key: "seed", skill_version: "chief-of-staff@1.4.0", thread_url: thread },
      created_at: iso,
      updated_at: iso,
    },
  }]
}

/**
 * One made-up website arrival and the agent's reply draft waiting on it: the form, the intake task with its two ledger
 * entries (created, draft queued) and the pending approval, hashed as the intake run hashes one. Its recipient is on
 * example.com, outside the send allow-list, so Approve and send on a preview records the decision and is refused at
 * the send: nothing can go out.
 */
function draftWaiting(iso: string): SeedDoc[] {
  const formId = "seed-form-1"
  const taskId = "seed-intake-1"
  const email = "jamie@example.com"
  const form: SeedDoc = {
    collection: "contact_forms",
    id: formId,
    data: {
      seed: SEED_MARK,
      firstName: "Jamie",
      lastName: "Example",
      company: "Example Brewing Co",
      email,
      phone: "210-555-0142",
      role: "Marketing Manager",
      organizationType: "Business",
      requestType: "Video production",
      timeline: "Next quarter",
      budgetRange: "$10,000 to $25,000",
      referralSource: "Instagram",
      message: "[Staging] Made-up message. We are opening a second taproom in the spring and want a short launch film and a few social cuts.",
      source: "434Media",
      created_at: iso,
    },
  }
  let task = newTask({ id: taskId, property: "434", objective: "intake-reply", workflow: "434-intake-qualification/draft", budgetUsd: 1, lineage: { event: `contact_forms:${formId}` }, now: iso })
  const a = draftApproval({
    id: "seed-ap-1",
    path: "intake_reply",
    taskId,
    payload: {
      from: "434 Media <hello@example.com>",
      to: [email],
      subject: "Your launch film for the new taproom",
      text: "Hi Jamie,\n\n[Staging] A made-up draft reply. Thank you for writing to us about the new taproom. A short launch film with a few social cuts is work we do often, and spring gives us room to plan it well.\n\nCould you share the opening date and where the taproom is? From there we can suggest a shoot day and an outline.\n\nThe 434 Media team",
    },
    reviewReason: "[Staging] First reply to a new website arrival; check the routing and the tone.",
    now: iso,
  })
  const entries = []
  const created = buildEntry(task, { kind: "task_created", actor: "system", refs: { event: `contact_forms:${formId}` } }, iso)
  task = advance(task, created)
  entries.push(created)
  const started = buildEntry(task, { kind: "run_started", actor: "skill:434-intake-qualification" }, iso)
  task = advance(task, started, "running")
  entries.push(started)
  const queued = buildEntry(task, { kind: "draft_queued", actor: "skill:434-intake-qualification", refs: { approval: a.id, event: `contact_forms:${formId}` }, hashes: { draft: a.hash }, outcome: "qualified" }, iso)
  task = advance(task, queued, "awaiting_review")
  entries.push(queued)
  return [
    form,
    { collection: AGENT_TASKS_COLLECTION, id: taskId, data: { ...task, seed: SEED_MARK } },
    ...entries.map((e) => ({ collection: AGENT_LEDGER_COLLECTION, id: e.id, data: { ...e, seed: SEED_MARK } as Record<string, unknown> })),
    {
      collection: "crm_send_approvals",
      id: a.id,
      data: {
        ...a,
        seed: SEED_MARK,
        routing: { outcome: "qualified" },
        intake: { policyVersion: "staging", record: "[Staging] A made-up intake record.", nextOwner: "Founder", due: iso.slice(0, 10), returnCondition: "No reply in five business days", model: "anthropic/claude-sonnet-5.5" },
        arrival: { formId, receivedAt: iso },
      },
    },
  ]
}

/**
 * An invented base ICP (TSK-130), so a preview's prospecting translator reads `icp_base/base` from Firestore as
 * production does once the seed is loaded. The id is the reader's (ICP_BASE_DOC), not `seed-`, because the reader reads
 * that one document; the `seed` mark still says who wrote it. The text describes a made-up market for a made-up studio:
 * it is not 434's ICP, which lives only in 434-context's seed and production.
 */
export const SEED_ICP_BASE_TEXT = [
  "# Base ICP (staging, invented)",
  "",
  "This is an invented targeting brief for a preview. It describes no real company's market.",
  "",
  "## Who we look for",
  "",
  "- Regional organizations in the United States that run a public program and need to show it.",
  "- A named marketing or communications lead who can approve a pilot.",
  "",
  "## Industries (positive signals)",
  "",
  "- Museums and cultural venues",
  "- Community colleges",
  "- Outdoor recreation",
  "",
].join("\n")

function icpBase(iso: string): SeedDoc {
  return {
    collection: CRM_COLLECTIONS.ICP_BASE,
    id: ICP_BASE_DOC,
    data: { key: ICP_BASE_DOC, text: SEED_ICP_BASE_TEXT, source: "staging seed (invented)", seed: SEED_MARK, updated_at: iso },
  }
}

/**
 * A finished, made-up filming trip with its frozen itinerary (lib/firestore-travel-itineraries.ts), so a preview's
 * admin can open /travel/seed-staging-trip/tester and see a final itinerary: one flight, one hotel and one shoot with an
 * editor note. Invented throughout; the trip is in the past, so the page reads it as final.
 */
export const SEED_TRAVEL_PROJECT = "seed-staging-trip"
function frozenTrip(iso: string): SeedDoc[] {
  return [{
    collection: "travel_projects",
    id: SEED_TRAVEL_PROJECT,
    data: {
      seed: SEED_MARK,
      client: "Example Ventures",
      purpose: "[Staging] Filming trip",
      year: 2026,
      startDate: "2026-01-12",
      endDate: "2026-01-14",
      travelers: {
        tester: {
          name: "Staging Tester",
          displayName: "Staging Tester",
          routeStops: [
            { code: "SAT", city: "San Antonio", dates: "Jan 12", home: true },
            { code: "ORD", city: "Chicago", dates: "Jan 12–14" },
            { code: "SAT", city: "San Antonio", dates: "Jan 14", home: true },
          ],
        },
      },
      created_at: iso,
      updated_at: iso,
    },
  }, {
    collection: `travel_projects/${SEED_TRAVEL_PROJECT}/itinerary`,
    id: "final",
    data: {
      seed: SEED_MARK,
      frozenAt: iso,
      source: "staging-seed",
      days: [
        {
          id: "seed-day-1",
          date: "2026-01-12",
          dayType: "Travel",
          events: [
            {
              id: "seed-flight-1", kind: "flight", departureAt: "2026-01-12T14:00:00.000Z", arrivalAt: "2026-01-12T16:30:00.000Z",
              origin: "SAT", destination: "ORD", carrier: "Example Air", flightNumbers: "EX123", confirmation: "STG001",
              bookingReference: "", connection: "", amexBooking: "", checkedBag: "Expected", notes: "[Staging] A made-up flight.",
            },
            {
              id: "seed-hotel-1", kind: "hotel", checkInAt: "2026-01-12T21:00:00.000Z", checkOutAt: "2026-01-14T17:00:00.000Z",
              name: "Example Hotel Chicago", address: "100 Example St, Chicago, IL", confirmation: "STG-H-002", bookingReference: "",
              roomType: "King", reservationUnder: "Staging Tester", authorizedGuest: "", notes: "[Staging] A made-up stay.",
            },
          ],
        },
        {
          id: "seed-day-2",
          date: "2026-01-13",
          dayType: "Filming",
          events: [
            {
              id: "seed-shoot-1", intakeId: "seed-shoot-1", kind: "shoot", company: "Example Robotics",
              startAt: "2026-01-13T15:00:00.000Z", endAt: "2026-01-13T17:00:00.000Z", location: "200 Sample Ave, Chicago, IL",
              mapUrl: "", contactName: "Casey Example", contactPhone: "(210) 555-0142", intervieweeName: "Morgan Sample",
              intervieweeLinkedIn: "", questions: ["[Staging] What are you building?", "[Staging] Why now?"],
              editorNotes: [{ id: "seed-note-1", body: "[Staging] Good light by the window.", author: "Staging Tester", createdAt: "2026-01-13T18:00:00.000Z" }],
            },
          ],
        },
      ],
    },
  }]
}

/** The smallest Firestore surface the writer needs, so a test can pass a fake. */
export interface SeedDb {
  batch(): { set(ref: unknown, data: Record<string, unknown>): unknown; commit(): Promise<unknown> }
  collection(name: string): { doc(id: string): unknown }
}

/** Writes the seed to c434-staging. Refuses any other project before it touches the database. */
export async function writeStagingSeed(db: SeedDb, projectId: string | undefined | null, docs: SeedDoc[]): Promise<Record<string, number>> {
  assertStagingProject(projectId)
  const batch = db.batch()
  const counts: Record<string, number> = {}
  for (const d of docs) {
    batch.set(db.collection(d.collection).doc(d.id), d.data)
    counts[d.collection] = (counts[d.collection] ?? 0) + 1
  }
  await batch.commit()
  return counts
}

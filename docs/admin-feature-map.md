# Admin feature map

Generated from `lib/admin-feature-map.ts` by `tsx scripts/admin-feature-map.ts --write`. Do not edit by hand:
`lib/__tests__/admin-feature-map.test.ts` fails when this file differs from what the script writes.

Who opens a page comes from `ADMIN_PAGE_ROLES` in `lib/admin-roles.ts`. S is a super admin, F a full admin,
C crm_only and I an intern; a super admin holds every role, "all" is every role, and "founder" is the founder guard.
Routes are folders under `app/api/admin/`; outside routes are under `app/api/`.

| Area | Pages | API | Who opens it | Walkthrough |
|---|---|---|---|---|
| To do | `/admin/todo`, `/admin` (redirects here), `/admin/review` (redirects here) | `todo`, `crm/tasks`, `review`, `crm/migrate-tasks`, `pilot-migration`, `refs` | all | `e2e/walkthrough/todo.spec.ts` |
| Overview | `/admin/overview` | `crm` | all | `e2e/walkthrough/overview.spec.ts` |
| Prospect | `/admin/prospect` | `prospecting` | all | `e2e/walkthrough/prospect.spec.ts` |
| People and Inbox | `/admin/people`, `/admin/people/cleanup`, `/admin/inbox` (redirects here) | `core`, `core/cleanup`, `core/google-contacts`, `contact-forms` | all (`/admin/people`); founder (`/admin/people/cleanup`) | `e2e/walkthrough/people.spec.ts` |
| Leads | `/admin/leads`, `/admin/leads/import-partner-list` | `leads`, `followups` | all (`/admin/leads`); S, F, C (`/admin/leads/import-partner-list`) | `e2e/walkthrough/leads.spec.ts` |
| Opportunities | `/admin/opportunities` | `crm/opportunities`, `crm/clients`, `crm/tags` | all | `e2e/walkthrough/opportunities.spec.ts` |
| Funnel KPIs | `/admin/kpis` | `kpis` | all | `e2e/walkthrough/kpis.spec.ts` |
| Audiences | `/admin/audiences`, `/admin/more-human-than-human` (redirects here) | `audiences`, `email-signups`, `email-lists-firestore`, `event-registrations`, `submissions`, `mailchimp`, `migrate-partner-leads-to-audience` | S, F, I | `e2e/walkthrough/audiences.spec.ts` |
| Analytics | `/admin/analytics`, `/admin/analytics-web`, `/admin/analytics-instagram`, `/admin/analytics-portfolio` | `analytics`, `instagram`; outside: `analytics`, `instagram` | S, F, I | `e2e/walkthrough/analytics.spec.ts` |
| AI Studio | `/admin/studio` | `crm/assets`, `crm/generate-asset`; outside: `upload` | all | `e2e/walkthrough/studio.spec.ts` |
| Blog | `/admin/blog`, `/admin/blog/preview/[id]` | none; outside: `blog` | S, F | `e2e/walkthrough/blog.spec.ts` |
| Sales Deck | `/admin/deck`, `/admin/deck/[id]` | `crm/decks` | S, F, I | `e2e/walkthrough/deck.spec.ts` |
| Calendar | `/admin/content` | `content`, `crm/content-posts`, `content-pipeline`, `owned-meta` | all | `e2e/walkthrough/calendar.spec.ts` |
| Brands | `/admin/brands`, `/admin/brands/[id]` | `brands`, `brand-profiles` | S, F, C | `e2e/walkthrough/brands.spec.ts` |
| Feed | `/admin/feed-form`, `/admin/feed-form/preview/[id]` | none; outside: `feed-submit` | S, F, I (`/admin/feed-form`); S, F (`/admin/feed-form/preview/[id]`) | `e2e/walkthrough/feed.spec.ts` |
| Projects | `/admin/project-management`, `/admin/project-management/events/new`, `/admin/project-management/events/[id]`, `/admin/project-management/events/[id]/edit` | `project-management` | S, F | `e2e/walkthrough/projects.spec.ts` |
| SOPs | `/admin/sops` | `sops` | S, F, I | `e2e/walkthrough/sops.spec.ts` |
| Brand book | `/admin/brand` | none | S, F, C | `e2e/walkthrough/brand-book.spec.ts` |
| Events | `/admin/events` | `events`, `events-aims`; outside: `parse-event` | S, F | `e2e/walkthrough/events.spec.ts` |
| Cohorts and painpoints | `/admin/cohorts`, `/admin/cohorts/[id]`, `/admin/painpoints` | `crm/cohorts`, `crm/cohort-tasks`, `crm/painpoints`, `crm/builders` | all | `e2e/walkthrough/cohorts.spec.ts` |
| Settings | `/admin/opportunities/settings` | `team-members`, `crm/brand-goals` | S | `e2e/walkthrough/settings.spec.ts` |
| Agents | `/admin/agents` | `agent`, `engine` | founder | `e2e/walkthrough/agents.spec.ts` |
| Finance | `/admin/finance` | `finance` | founder | `e2e/walkthrough/finance.spec.ts` |
| On every page | none | `ask`, `profile`, `crm/notifications`; outside: `auth` | n/a (no page) | `e2e/walkthrough/every-page.spec.ts` |
| Legacy CRM records | none | `crm/pm-records`, `crm/sales-reps` | n/a (no page) | not walked: No admin page calls these routes (checked 2026-12-18); the walkthrough walks pages. |
| Staging only | none | `staging` | n/a (no page) | not walked: The walkthrough runs the seed before its journeys; it is a fixture, not an area people work in. |

## Actions narrower than opening an area, and what people do there

### To do

What a person does here: Work my tasks and All tasks; Open a task and comment on it; Approve a saved reply draft (the founder).

| Action | Kind | Decided by |
|---|---|---|
| Read my tasks and All tasks; open a task; comment | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Create or edit a task | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Delete a task | delete | ownsRecord (lib/admin-roles.ts): crm_only and interns only their own; full admins any |
| Delete a team's tasks in bulk | delete | requireFullAdmin: full admins and super admins |
| Review an agent draft; approve and send it | send | requireFounder: the founder's own addresses (lib/founder-guard.ts) |
| See or change the founder's own rows | founder | lib/founder-rows.ts: the founder only |
| Run the task migration | edit | requireSuperAdmin: super admins |
| Run the pilot migration; read the reference backfill plan | founder | requireFounder: the founder's own addresses (lib/founder-guard.ts) |

### Overview

What a person does here: See the pipeline at a glance.

| Action | Kind | Decided by |
|---|---|---|
| Read the pipeline summary | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |

### Prospect

What a person does here: Search in plain words; Review scored candidates; Approve them as leads.

| Action | Kind | Decided by |
|---|---|---|
| Read the prospecting budget | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Search, translate, reveal and approve candidates (Apollo credits; US-only cold gate) | paid | requireFullAdmin: full admins and super admins |

### People and Inbox

What a person does here: Find people and organizations; Triage website arrivals; Open Draft ready.

| Action | Kind | Decided by |
|---|---|---|
| Find, create and edit people and organizations; triage website arrivals; Lookup and restore | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Merge two people | delete | requireFullAdmin: full admins and super admins |
| Reply to a contact form | send | requireSendCapable: full admins and super admins; the founder's own session also confirms with Touch ID (requireStepUpIfFounder) |
| The founder's personal contacts and the Google Contacts sync | founder | requireContactsOwner: the founder |
| The Cleanup screen: plan, move and undo a run | founder | requireFounder: the founder's own addresses (lib/founder-guard.ts) |

### Leads

What a person does here: Work the scored queue; Research a lead; Draft outreach; Import a partner list; Promote a member.

| Action | Kind | Decided by |
|---|---|---|
| Read and edit leads; convert a lead; import a partner list (import page: full admins and crm_only) | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Delete a lead | delete | ownsRecord (lib/admin-roles.ts): crm_only and interns only their own; full admins any |
| Promote a partner-list member to a lead | create | hasFullAdmin, in the route |
| Research a lead; generate a draft (model credits) | paid | requireFullAdmin: full admins and super admins |
| Send outreach; start or resume a sequence | send | requireSendCapable: full admins and super admins; the founder's own session also confirms with Touch ID (requireStepUpIfFounder) |

### Opportunities

What a person does here: Move your deals through stages; Edit a deal and its owner.

| Action | Kind | Decided by |
|---|---|---|
| Create an opportunity | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| See, edit and move an opportunity | edit | maySeeDeal (lib/deal-owners.ts): the founder, whoever created it and whoever it is assigned to; for anyone else it is not there |
| Hand an opportunity on; delete it | delete | mayGiveDeal (lib/deal-owners.ts): the founder, or whoever created it |
| See each brand's yearly goal | read | requireFounder: the founder's own addresses (lib/founder-guard.ts) |
| Delete a client or a tag | delete | requireFullAdmin: full admins and super admins |

### Funnel KPIs

What a person does here: Read conversion, response time and lead quality.

| Action | Kind | Decided by |
|---|---|---|
| Read conversion, response time and lead quality | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |

### Audiences

What a person does here: See cohorts and partner lists; Export; Push to Mailchimp.

| Action | Kind | Decided by |
|---|---|---|
| Read cohorts, signups and partner lists; export | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Record a consent source; delete a signup or member | delete | requireFullAdmin: full admins and super admins |
| Push a tag to Mailchimp | send | requireFullAdmin: full admins and super admins |
| Run the signup and partner-lead migrations | edit | requireFullAdmin: full admins and super admins |

### Analytics

What a person does here: Read GA4, Search Console, Instagram and portfolio figures.

| Action | Kind | Decided by |
|---|---|---|
| Read GA4, Search Console, Instagram and portfolio figures | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Set goals; write annotations | edit | requireFullAdmin: full admins and super admins |

### AI Studio

What a person does here: Generate images and video; Reuse library assets.

| Action | Kind | Decided by |
|---|---|---|
| Browse and reuse library assets | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Generate images and video (model credits, under the spend caps) | paid | requireFullAdmin: full admins and super admins |

### Blog

What a person does here: Write, preview and publish posts.

| Action | Kind | Decided by |
|---|---|---|
| Write, preview and publish posts | publish | the page gate (full admins); app/api/blog's own guard |

### Sales Deck

What a person does here: Build and present a deck.

| Action | Kind | Decided by |
|---|---|---|
| Build and present a deck | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Delete a deck | delete | requireFullAdmin: full admins and super admins |

### Calendar

What a person does here: Approve, then schedule, then mark posts as posted.

| Action | Kind | Decided by |
|---|---|---|
| Read the calendar; create and edit posts | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Approve, schedule, send back and mark posted | publish | requireContentRunner / canRunContent: the content permission |
| Publish to an owned Meta page; connect Canva | publish | canSend and the content permission; the founder's own session also confirms with Touch ID (requireStepUpIfFounder); Canva: super admin, production only |
| Generate and run the content pipeline | paid | requireSuperAdmin: super admins |

### Brands

What a person does here: Read a brand; Edit a draft profile; Share the brand book.

| Action | Kind | Decided by |
|---|---|---|
| Read a brand and its shares | read | requireStaff: full admins and crm_only |
| Share the brand book with a vendor | send | requireSendCapable: full admins and super admins; the founder's own session also confirms with Touch ID (requireStepUpIfFounder) |
| Edit a draft profile; publish or restore a version | publish | requireSuperAdmin: super admins |

### Feed

What a person does here: Draft, schedule and publish Feed items.

| Action | Kind | Decided by |
|---|---|---|
| Draft, schedule and publish Feed items | publish | the page gate; app/api/feed-submit's own guard |

### Projects

What a person does here: Plan production events.

| Action | Kind | Decided by |
|---|---|---|
| Plan production events | edit | requireFullAdmin: full admins and super admins |

### SOPs

What a person does here: Read and edit SOPs.

| Action | Kind | Decided by |
|---|---|---|
| Read SOPs | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Edit SOPs | edit | requireFullAdmin: full admins and super admins |

### Brand book

What a person does here: View 434's brand book.

| Action | Kind | Decided by |
|---|---|---|
| View 434's brand book | read | the page gate |

### Events

What a person does here: Manage public events.

| Action | Kind | Decided by |
|---|---|---|
| Read events and their summary | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Edit or delete an event | edit | requireFullAdmin: full admins and super admins |

### Cohorts and painpoints

What a person does here: Run the cohort board; Log painpoints.

| Action | Kind | Decided by |
|---|---|---|
| Read the cohort board; create and edit cohort tasks; comment | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Change or delete someone else's cohort task | delete | ownsRecord (lib/admin-roles.ts): crm_only and interns only their own; full admins any |
| Edit cohorts, builders and painpoints | edit | requireFullAdmin: full admins and super admins |

### Settings

What a person does here: Manage team members and roles; Set brand goals.

| Action | Kind | Decided by |
|---|---|---|
| Read the team | read | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Manage team members and roles | edit | requireSuperAdmin: super admins; the founder's own session also confirms with Touch ID (requireStepUpIfFounder), except to deactivate, sign out everywhere or edit a profile |
| Read and set the brand goals | edit | requireFounder: the founder's own addresses (lib/founder-guard.ts) |

### Agents

What a person does here: Kill switch; Agent ledger; Exam reports.

| Action | Kind | Decided by |
|---|---|---|
| The kill switch, the agent ledger, exam reports, Polí, the skill scout and the step-up | founder | requireFounder: the founder's own addresses (lib/founder-guard.ts) |
| Run the engine's live check (model credits) | paid | requireSuperAdmin: super admins |

### Finance

What a person does here: Read QuickBooks figures.

| Action | Kind | Decided by |
|---|---|---|
| Read QuickBooks figures; connect and disconnect QuickBooks | founder | requireFounder: the founder's own addresses (lib/founder-guard.ts), with the step-up |

### On every page

What a person does here: Ask a question; Edit my own profile.

| Action | Kind | Decided by |
|---|---|---|
| Ask a question; confirm or undo what Ask did | edit | the person's own Ask permission and the Agents switch (lib/ask/policy.ts) |
| Send from Ask | send | requireFounder: the founder's own addresses (lib/founder-guard.ts) |
| Edit my own profile; read my notifications | edit | the caller's own records only |
| Notify a teammate of an assignment or comment | send | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |

### Legacy CRM records

| Action | Kind | Decided by |
|---|---|---|
| Read and write PM records and sales reps | edit | requireAdmin: every role (admin-route-roles.test.ts, PLAIN) |
| Delete one | delete | requireFullAdmin: full admins and super admins |

### Staging only

What a person does here: Load made-up data on a preview.

| Action | Kind | Decided by |
|---|---|---|
| Load the made-up staging records | create | isPreview, checkAuthProject and a super admin (404 off a preview) |

# docs/

Status index. A plan document reads as current intent unless it says otherwise,
so check here before treating anything in this folder as work still to do.

## Live reference — describes how the system works today

| Doc | What it covers |
|---|---|
| [admin-feature-map.md](admin-feature-map.md) | Every admin area: its pages and API routes, who opens it, the actions narrower than opening it, and its walkthrough journey. Generated from `lib/admin-feature-map.ts` by `tsx scripts/admin-feature-map.ts --write`; never edited by hand. |
| [content-studio-models.md](content-studio-models.md) | Curated image/video model roster for the Studio picker. Source of truth is `lib/ai-gateway-models.ts`; this is a snapshot. |
| [crm-draft-regression-tests.md](crm-draft-regression-tests.md) | How to run the checks that keep a new CRM draft visible: offline, and against the Firestore emulator. |
| [owned-meta-publisher.md](owned-meta-publisher.md) | Design notes for the publisher that posts to 434's own Meta accounts. Its status line dates from October 2026; the code is what runs today. |
| [travel-itinerary.md](travel-itinerary.md) | The `/travel/` pages: how a route is built, and which clock each time follows. |
| [standards/](standards/) | Where to find the governing documents, which live in the 434 context store. Pointers only: nothing governing is copied here. |

## Moved out (TSK-130)

This repository is public, so four sales playbooks moved to the private 434-context repository,
`04 Build/Sales Playbooks/`: `sales-funnel.md` (the funnel model the admin is organized around),
`funnel-step2-icp.md` (Step 2), `outreach-sequence.md` and `apollo-updates.md`. The base ICP the
prospecting translator reads moved to Firestore, `icp_base/base`, loaded from 434-context's seed.
Their history here stays in git.

## Active — work in flight

| Doc | Status |
|---|---|
| [crm-funnel-alignment-plan.md](crm-funnel-alignment-plan.md) | Decisions locked 2026-07-05 |
| [funnel-roadmap.md](funnel-roadmap.md) | Sequencing for the funnel series below; Step 1 built, rest pending |
| [funnel-kpi-step1.md](funnel-kpi-step1.md) | Step 1 — built, not yet visually verified against live data |
| [funnel-ia-plan.md](funnel-ia-plan.md) | Parts A/B built; rest not |
| [funnel-ia-pipeline.md](funnel-ia-pipeline.md) | Refines the Pipeline section — not yet built |

## Archive — shipped or superseded

[archive/](archive/) holds plans whose work is done. They describe what was
built and why, not what to build. Don't action them.

| Doc | Why archived |
|---|---|
| [archive/sales-deck-plan.md](archive/sales-deck-plan.md) | Phases 1a–3 shipped 2026-07-07 |
| [archive/crm-funnel-reconciliation.md](archive/crm-funnel-reconciliation.md) | Feedback notes superseded by `crm-funnel-alignment-plan.md` |

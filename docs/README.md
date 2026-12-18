# docs/

Status index. A plan document reads as current intent unless it says otherwise,
so check here before treating anything in this folder as work still to do.

## Live reference — describes how the system works today

| Doc | What it covers |
|---|---|
| [sales-funnel.md](sales-funnel.md) | The funnel model the whole admin is organized around. Start here for orientation. |
| [admin-feature-map.md](admin-feature-map.md) | Every admin area: its pages and API routes, who opens it, the actions narrower than opening it, and its walkthrough journey. Generated from `lib/admin-feature-map.ts` by `tsx scripts/admin-feature-map.ts --write`; never edited by hand. |
| [content-studio-models.md](content-studio-models.md) | Curated image/video model roster for the Studio picker. Source of truth is `lib/ai-gateway-models.ts`; this is a snapshot. |
| [../lib/prospecting/icp-base.md](../lib/prospecting/icp-base.md) | The base ICP. Not just documentation — it is prompted into the prospecting translator with the `icp_cohorts` rows, so edits change live filter behavior. |
| [standards/](standards/) | Governing documents mirrored from the 434 context store. Byte-identical copies, never edited here. Currently the Display and Design Standard, which governs the Work page and any surface rendering portfolio records. |

## Active — work in flight

| Doc | Status |
|---|---|
| [apollo-updates.md](apollo-updates.md) | Apollo Basic-plan alignment, Wave 2 in progress |
| [crm-funnel-alignment-plan.md](crm-funnel-alignment-plan.md) | Decisions locked 2026-07-05 |
| [outreach-sequence.md](outreach-sequence.md) | Phase 1 building |
| [funnel-roadmap.md](funnel-roadmap.md) | Sequencing for the funnel series below; Step 1 built, rest pending |
| [funnel-kpi-step1.md](funnel-kpi-step1.md) | Step 1 — built, not yet visually verified against live data |
| [funnel-step2-icp.md](funnel-step2-icp.md) | Step 2 — not yet built |
| [funnel-ia-plan.md](funnel-ia-plan.md) | Parts A/B built; rest not |
| [funnel-ia-pipeline.md](funnel-ia-pipeline.md) | Refines the Pipeline section — not yet built |

## Archive — shipped or superseded

[archive/](archive/) holds plans whose work is done. They describe what was
built and why, not what to build. Don't action them.

| Doc | Why archived |
|---|---|
| [archive/sales-deck-plan.md](archive/sales-deck-plan.md) | Phases 1a–3 shipped 2026-07-07 |
| [archive/crm-funnel-reconciliation.md](archive/crm-funnel-reconciliation.md) | Feedback notes superseded by `crm-funnel-alignment-plan.md` |

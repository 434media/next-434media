# 434 Media — admin platform

Next.js (App Router) marketing site + internal admin platform for 434 Media, a
San Antonio media company. The public site serves the brand; `/admin` is a
custom CRM, content studio, and outbound pipeline built on Firestore.

Read [README.md](README.md) for the full tour — folder structure, env vars,
module-by-module detail. This file is only the things that will bite you.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Gotchas

**pnpm only.** `packageManager` is pinned and `package-lock.json` is
gitignored. Running `npm install` creates a competing lockfile and drifts the
tree — use `pnpm install` / `pnpm add`. Transitive CVE pins live in
`pnpm.overrides` in [package.json](package.json).

**Never run `vercel --prod`.** The GitHub integration auto-deploys `main` to
production. A manual deploy creates a duplicate. Push and let it fire.

**Don't write to `main`.** Application changes take a dedicated branch, the `verify` check, and a
pull request; a direct commit to `main` needs explicit founder approval (master 7.6 and 11.4;
register IMP-31, IMP-59). Every pull request merges by one of four lanes (master 7.6, "Review and
merge"; 434-context Contributor Standard §10), and takes the strictest lane of any file it changes:
1. **Rule changes** (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `docs/standards/`, `CODEOWNERS`): the
   founder approves.
2. **Sensitive code**: sign-in and permissions, money, permanent deletes, secrets, and anything that
   sends email or posts. The founder approves, even when nobody sees it.
3. **Code people see**: post the preview link; the founder sees it (`/seen`); the review agent and
   the checks approve.
4. **Everything else**: merges once the checks pass.

The lane map is [.github/CODEOWNERS](.github/CODEOWNERS). Code you add in a lane-2 category at a
path it does not cover goes into the map in the same pull request; if unsure, take the stricter
lane. An agent never merges (except the coordinating session, which may merge one named pull
request on the founder's typed go-ahead until the repository's agents have their own identity;
Contributor Standard §10), approves (except the review agent, in lane 3), enables a bypass or
changes a ruleset. **The rulesets are in force:** `main: four lanes` has been active here and in
434-context since 2026-11-17 (434-context `04 Build/434_Four_Lane_Setup.md`). Here it requires the
`verify` and `lanes` checks, and a code owner's review on an owned path. One designated writer per task: if another
agent already holds a task or branch, report the conflict rather than writing alongside it.

**Before building or materially revising anything anyone will look at, run the
artifact preflight** in §1.1 of the Display and Design Standard
(`docs/context/00 Governing/434_Display_and_Design_Standard.md`). It applies to
every surface, not only the Work page. For a 434-branded surface, the visual
authority is `docs/context/07 Visual System/` — do not derive a value it already
specifies. For an owned property such as MilCityUSA, TXMX Boxing or VemosVamos,
or for a client brand, that brand's own identity governs (MilCityUSA's is
`docs/context/06 Standards/Brand Profiles/MilCityUSA_Visual_Standard.md`), and
the 434 system applies only where the 434 mark itself appears. Where no
surface-specific subsection exists, build the simplest provisional treatment and,
in the same task, write that surface's subsection marked Provisional, as §1.1
sets out; where one exists, start from it. This is a pointer: the rules and values live in
those documents and are deliberately not restated here.

**After any merge that touches CSS, verify the served stylesheet.** Fetch the
deployed HTML, read the stylesheet path out of it — on this project
`/_next/static/immutable/chunks/*.css`, *not* `/_next/static/css/` — and grep
that file for the declaration you changed. Or build without the cache:
`forceNew=1` on the deployments API is the CLI's `--force` and skips the build
cache. "Touches CSS" includes a component whose Tailwind classes change, since
the stylesheet is compiled from class usage.

A matching commit SHA on a green deployment is **not** evidence of correct
output. On 2026-09-29 a build from the right commit served the previous commit's
CSS: `Restored build cache from previous deployment`, compiled in 5.1s, and
Turbopack never invalidated `app/globals.css`. Nothing failed, the page
rendered, and one colour was silently the old one. Promoting or re-aliasing a
deployment does not fix this — that is a different failure.

**Every build starts without the build cache.** `VERCEL_FORCE_NO_BUILD_CACHE=1`
is set on the Vercel project for Preview and Production (founder decision,
2026-10-07). It lives in Vercel's project settings, not in git, so nothing in
this tree shows it — check it there. The founder set it by hand in the dashboard
on 2026-10-07, when the Vercel connector could not write project environment
variables. The connector now lists, creates and edits them and redeploys
(tested 2026-12-14; see the capability register,
`docs/context/"04 Build"/434_Capability_Register.md`). It skips restoring the cache; a fresh cache
is still uploaded and simply never read. Documented under "Managing Build cache"
in Vercel's [Troubleshoot a build](https://vercel.com/docs/deployments/troubleshoot-a-build).
Why: the 2026-09-29 failure above, and on 2026-10-07 it could not be reproduced
off Vercel — the same commit pair rebuilt locally from a restored cache came out
correct — so the mechanism is not established, and skipping the cache is the
only remedy that has actually fixed it. It costs about 40 s a build (roughly 80 s
instead of 40 s). Do **not** substitute `turbopackFileSystemCacheForBuild` in
`next.config.ts`; that bets on a mechanism nobody has shown. Revisit only if
Vercel or Next.js documents a fix for restored-cache staleness and a test build
on a CSS-only change, with the cache restored, serves the new CSS. The
served-stylesheet check above stays until the founder retires it.

**The founder works directly here, and merges wait for review.** He no longer
relays prompts from a claude.ai thread; threads are for context and review.
**Before any merge in lanes 1 and 2 in either repository, and before any change
to the master, the register, a standard or the build sequence, write a short
summary of the change and its evidence for the founder to take to a thread, and
wait for his go-ahead.** Once a repository enforces the lanes, lane 3 waits only
for him to see the preview, and lane 4 for nobody. The gate is narrow on purpose: it covers those merges and the four
governing artifacts, not ordinary work, reads, branches or drafts. Everything
reversible proceeds; a rule change or sensitive code stops for the founder.
Before handing him any step, check the capability register
(`docs/context/"04 Build"/434_Capability_Register.md`): if an agent can do it,
an agent does; a stale line is tested first; a founder-only step names the
register's reason. **One approval covers the job's named follow-ons:** an
approval ask lists them (for example: switch it on, redeploy, smoke test), and
his one yes covers them all. Only a step outside what was named, or one that is
irreversible, involves money or sends to people, comes back to him.

**One thread directs this agent at a time.** Only one conversation holds the writer role for Claude Code; a second thread issuing work at the same time is the two-writer failure 11.4 forbids, arriving through the front door. If another thread is mid-task, report the conflict rather than writing alongside it.

**Work outside the build sequence waits.** The order of work is the build sequence in `434_Process_Log_and_SOP.md`. A task that is not in it waits until the founder approves it, not because the idea is wrong, but because an order nobody can see is not an order. Raise it; do not start it. Once he approves, the executor writes the build-sequence entry itself, by pull request to 434-context (see "Context files" below).

**Before any disable, delete, rotation or permission reduction, run the
pre-change check.** This covers a credential, account or resource, and
applies to proposing the change as well as making it. It mirrors 434-context's
`CLAUDE.md`. Record three things:

- **Consumers:** search the code of every repository in
  `docs/context/"04 Build"/434_System_Map.md` (clone them; GitHub's code
  search misses private repositories), and list the environment variables in
  every Vercel project there. Record each code path, script, cron, environment
  variable and machine that uses the target, and how it was established.
- **Last use:** console evidence where it exists (Policy Analyzer's
  last-authentication query, runtime logs), with its date and the window it
  covers.
- **Owner:** of the credential, account or resource, and of each consumer.

Put the evidence in the proposal and the run log. **If any consumer is
unverified, the proposal says so, and nothing changes until it is resolved.**

**Jurisdiction policy is one allow-list.** Where 434 Media may cold-outreach is
master 5.3: the United States only. In code the single source of truth is the US
allow-list in [lib/prospecting/scorer.ts](lib/prospecting/scorer.ts)
(`isColdOutreachAllowed`, `isColdLocationAllowed`, and `coldOutreachGateForLead`
for CRM leads). It fails closed: a blank, unknown or unreadable country is
blocked. Every cold surface must gate on it rather than re-listing countries:
today the prospecting search, scoring and approval, the 1:1 send-outreach and
every outreach-sequence step. Cold is the lead's `source` (`COLD_LEAD_SOURCES`:
`"prospected"` and `"partner"`), and on a cold lead the gate's inputs (`source`,
`country`, `location`) are locked against edits; warm and inbound contacts, broadcasts (consent-gated),
contact-form replies and the brand-book share are not jurisdiction-gated by it.
`EXCLUDED_COUNTRIES` / `EXCLUDED_COUNTRY_CODES` stay only for the brand-book
share and the Meta Pixel; they are not the cold gate. Documentation points here
instead of listing countries. The only other lists are inputs the code runs on:
the translator's prompt and the base ICP (`icp_base/base` in Firestore), which the model reads.

**The exposure check runs before each push.** This repository is public, so 434's gates, rates, internal costs and
bands never enter it. `git config core.hooksPath .githooks` (once per clone; worktrees share it) turns on
`.githooks/pre-push`, which runs 434-context's `check_public_exposure.py` through `docs/context` on every commit being
pushed and refuses the push on a hit, printing path and line only. Never skip it with `--no-verify` (capability register
CAP-102). In `verify`, the canon check's "business content" rule flags money-shaped figures on added lines; mark a
published or made-up one with `canon: public figure` or `canon: invented figure` on its line or the line above, and
never restate a figure anywhere to clear a hit (register IMP-33).

**Mailchimp tags are code-owned.** Exactly one live audience (`434 Media`,
`7fa6fbcb82`) segmented by the taxonomy in
[lib/mailchimp-tags.ts](lib/mailchimp-tags.ts). The app is the *sole* writer —
hand-tagging in the Mailchimp UI shows up as drift. Never invent a tag string
outside that module.

**"Brands" (formerly "Properties") — and still "platforms" — means the CRM brand
roster.** TXMX Boxing, VemosVamos, MilCityUSA, DEVSA, Digital Canvas. The admin
UI now says **Brand** ("Brand Goals", "Brand fit", "All brands"; founder,
2026-10-19). It said "Property" before. The code still says `brand`,
`platform` and, in places, `property` — field names, the `Brand` type,
`BRANDS`, `ContentProperty`, `CONTENT_PROPERTIES`, `PIPELINE_PROPERTIES`,
`PLATFORM_OPTIONS`, the `brand-goals` tab key. That mismatch is deliberate:
renaming identifiers would break stored Firestore values for no user benefit.
So expect any of these words in a request, and never rename the identifiers to
match the display word.

"Brand" is one word for any brand the admin and content engine serve, 434-owned
or client (founder, 2026-10-19): the Brands area, brand page, brand profile and
onboarding SOP cover both, so nobody has to remember two names for the same
thing. Today's CRM roster above holds 434's own brands; client brands join
through the same Brands area. **"Platforms for Brands"** and **"Productions for
Brands"** (master Section 4.3) are names of commercial engagement models, not a
second meaning of brand — don't use them as labels for a brand.

**Not to be confused with a GA4 property.** `propertyId` and `?property=` in
`analytics-web` and `analytics-portfolio` are Google Analytics properties, an
unrelated sense of the word. `components/analytics/BrandPeekDrawerWeb.tsx`
already renders "Property" in that sense, and that stays.

This roster is the internal taxonomy, not public display text, and is
intentionally separate from the master's Section 4 names.
Brands are defined in code; their targets are runtime-editable in settings.

**Firestore is the source of truth.** The CRM reads from single canonical
collections. Named databases are read directly and normalized *at read time* —
they are deliberately not migrated into the default DB.

**Task fields that look dead aren't.** `is_opportunity`, `disposition`, and
`doc` on a task are load-bearing in the kanban. Don't prune them.

**No `Sparkles` or `Wand2` icons.** Pick something semantically grounded
instead — these read as generic AI filler.

**Brand profiles live in Firestore, not in this repository** (plan v11 Step 1).
Each brand's rules for the content engine (editorial and headline rules, series
and Canva templates, research and photo briefs, seed shape, examples) are one
document, `brand_profiles/<id>`, with every published version kept in its
`versions` subcollection. Edit a draft, then Publish: Publish validates with
`validateProfile` ([lib/content-pipeline/profile.ts](lib/content-pipeline/profile.ts))
and refuses an invalid profile; Restore republishes an earlier version as a new
one. Until the Brands area's screens exist (Step 4), a working session edits
through [scripts/brand-profiles/profile.ts](scripts/brand-profiles/profile.ts)
or the `/api/admin/brand-profiles` routes, the same publish path. Never commit a
profile, its rules or its seeds here: the repository is public, and
`python3 scripts/check_drift.py` fails if `lib/brand-profiles/` comes back.
Earlier versions of `lib/brand-profiles/milcity.json` remain in git history;
history is not rewritten.

- **Read fresh, never cached.** Every entry point reads the published profile
  from the database ([lib/firestore-brand-profiles.ts](lib/firestore-brand-profiles.ts))
  and runs the engine inside `withProfile()`
  ([lib/content-pipeline/brand.ts](lib/content-pipeline/brand.ts)). `BRAND`,
  `SERIES` and `KIND_CODE` are live views of the profile in scope and throw
  outside one. This is a deliberate exception to the firestore-collection
  skill's 30-second cache.
- **Stamped.** Every post the pipeline writes carries `profile_version_id`
  (`milcity@v1`) on `crm_content_posts`.
- **Backed up as a record, pulled by 434-context.** The site holds no token
  that can write to 434-context (founder, 2026-10-19: "No backup token on the
  site"; plan v11.1 Step 2b). A daily workflow in 434-context finds the highest
  `06 Standards/Brand Profiles/Published/<id>/v<n>.json` it holds, calls the
  read-only `GET /api/brand-profiles/backups?after=<id>:<n>` (gated by its own
  credential, `BRAND_PROFILE_BACKUP_READ_TOKEN`, not the admin session), writes
  each newer record and opens a pull request; the founder's merge is the
  approval. Nothing is written back, so versions carry no backup status (older
  ones still have a stored `backup` field; it is ignored). Don't reintroduce a
  write path from the site to 434-context.
  434-context is no longer where profiles are edited, and its
  `brand_profile_extract.py` is no longer the way in.
- **Tests run on an invented fixture.** By default the content-pipeline and
  brand-profile tests use `lib/__tests__/fixtures/brand-profile.fixture.json`,
  an invented brand with made-up text and template ids, so they run anywhere,
  CI included. `BRAND_PROFILE_FILE` (a private copy outside the repository) or
  `FIRESTORE_EMULATOR_HOST` runs them on the real profile. Tests and scripts
  never touch production by default: the scripts need `--production`.

## Working on the AI paths

All model calls route through the Vercel AI Gateway via
[lib/ai-gateway-text.ts](lib/ai-gateway-text.ts) — one key, one billing
surface. Model slugs are Gateway-style (`anthropic/claude-opus-5`); verify a
new slug exists at `https://ai-gateway.vercel.sh/v1/models` before adding it.

**The token trap:** on Claude 5 models thinking is on by default and
`maxTokens` caps thinking *plus* visible text together. A budget sized for the
answer alone gets eaten by reasoning and the response truncates mid-sentence
with `finishReason: "length"` — no exception, just a cut-off email. Leave
generous headroom (unused headroom is free; output bills per token generated)
and prefer `effort: "low"` over disabling thinking. Disabling it on Opus 5 can
make the model emit tool calls as plain text that silently never run, which
would break the translator's forced-tool contract.

Large, byte-stable system prefixes should set `cacheSystem: true` — the ICP doc
alone drops a translation from ~$0.019 to ~$0.0052 on the cached path.

## Reference

- [docs/README.md](docs/README.md) — status index for `docs/`. Says which plans
  are live intent and which are shipped. Check it before actioning any plan;
  `docs/archive/` describes finished work, not current intent.
- The base ICP the prospecting translator is prompted with, alongside the
  `icp_cohorts` rows, is `icp_base/base` in Firestore
  ([lib/firestore-icp-base.ts](lib/firestore-icp-base.ts)). It is canonical in
  434-context's seed (`05 System of Record/seed/icp_base.json`), loaded by
  `sor-sync`; editing it there changes live filter behavior. It moved out of this
  public repository in TSK-130, with the sales playbooks (434-context,
  `04 Build/Sales Playbooks/`).
- [docs/standards/](docs/standards/) — where to find the governing documents
  that govern code. Nothing governing is copied here: the Display and Design
  Standard, which governs the Work page and any surface rendering portfolio
  records, is read through `docs/context`. Read its version line and work from
  the version you read. Commercially sensitive documents — pricing, the ICP
  source, qualification — are not readable from this repository at all, because
  it is public. See [docs/standards/README.md](docs/standards/README.md).

## Business skills live in 434-context, not here

This repository is public, so it carries no business procedure. Every business
skill is an SOP in `docs/context/"06 Standards/"`, its scripts in 434-context,
and a thin adapter in 434-context's `.claude/skills/`. The Skill Building
Standard is `docs/context/"06 Standards/Skill_Building_Standard.md"`. **To run a
business skill, work in a session opened on 434-context** (with this repository
alongside for the website half); the skills load there natively, on any machine
or in the cloud. Nothing is installed on a machine. A session here can read an
SOP through `docs/context`, but does not run the skill from here.

| Skill | SOP |
|---|---|
| add-work-record | `06 Standards/Work_Record_SOP.md` |
| meta-account-governance | `06 Standards/Meta_Account_Governance_SOP.md` |

The skills in `.claude/skills/` here are code conventions only — how to edit
this repository's code. Never add a business procedure, an account identifier,
a recovery detail or an internal process to this repository.

## Environment

This machine is a MacBook Air (Apple Silicon) on macOS 27, with bash as the
shell and the Command Line Tools Python 3.9 as the interpreter. ffmpeg comes
from the Python package `imageio-ffmpeg` and is reached through
`imageio_ffmpeg.get_ffmpeg_exe()`; it is never on PATH, and its absence from
PATH is not evidence that it is missing. Homebrew is not installed. Never install, upgrade or remove a package, binary
or tool without the founder's approval. When a tool appears to be missing, check
this section first; if the problem persists, stop and report the interpreter,
the command and the error rather than working around it.

## Verifying

`npx tsc --noEmit` currently reports pre-existing errors in the Instagram,
Shopify, and framer-motion code plus stale `.next` validator types. Check that
your files are clean rather than expecting a zero exit.

## Generated from the master — never hand-edited

[lib/work-records.ts](lib/work-records.ts),
[lib/brand-records.ts](lib/brand-records.ts) and
[lib/master-manifest.json](lib/master-manifest.json) are build output, written
by `docs/context/"04 Build"/master_extract.py` from the canonical
master — Section 4 for the work records, Sections 1.1, 1.3 and 1.4 for the
brand strings. **Do not hand-edit any of them, and do not let a formatter touch
them.** The manifest records a sha256 prefix of each artifact, so any rewrite —
a stray edit, a Prettier run, `eslint --fix` — changes the hash and trips the
drift check. All three paths are excluded in `.prettierignore` and
`eslint.config.mjs` for that reason.

`BRAND_RECORDS` carries the canonical definition, the approved short descriptor
and spoken introduction, and both motto forms. **`mottoPlain` is for
machine-read fields** — JSON-LD `slogan`, image `alt`, metadata. **`mottoStyled`
is for visual display**, including text drawn into an image. Never let one form
leak into the other, and never concatenate the motto with anything.

**Before any work touching Section 1 or Section 4 content or those files, check for drift:**

```
python3 scripts/check_drift.py
```

It reports whether the master has moved since the artifacts were written and
re-hashes the extract to catch a hand edit. It exits 0 when the master is not
reachable — `docs/context` is a symlink to a local clone of the private
context repo, and a clone without it cannot answer the question. That is why
it is a local tool and **not** a CI check: in CI it would pass unconditionally. What CI checks
instead is that the page still renders every published record
([scripts/verify-work-page.ts](scripts/verify-work-page.ts)) — the failure a
hash cannot catch.

**After any Section 1, Section 4.3 or portfolio-record change, regenerate:**

```
python3 docs/context/"04 Build"/master_extract.py \
  --emit-models lib/commercial-models.ts \
  --emit-brand lib/brand-records.ts
python3 docs/context/"05 System of Record"/scripts/emit_work_records.py \
  docs/context/"05 System of Record"/seed lib/work-records.ts
```

The work records are canonical in the system-of-record seed, not the master, so
`lib/work-records.ts` comes from `emit_work_records.py`. `master_extract.py
--emit-web` is retired and refuses to run. `--emit-models` writes the 4.3
commercial-model definitions the Work page renders; `--emit-brand` writes the
Section 1 strings. All three update `lib/master-manifest.json`.

`master_extract.py` finds the master via `--master`, then `MASTER_CONTEXT_PATH`, then
the repo's own `docs/context` symlink, then `~/434/docs/context`. Either of the
first two may name the document itself or the directory holding it — so a clone
without the symlink can still regenerate by pointing at a local copy.

**A master edit and its regeneration are one motion, not two.** A Section 4
change that is not regenerated leaves the site rendering the previous version
of the record, and nothing in the page will look wrong.

The seed is strict: `validate.py` in `05 System of Record` checks every record
against `portfolio_record.schema.json`, which admits no field outside it, so a
record that invents a field fails validation rather than silently not
rendering. `emit_work_records.py` emits an allowlist of public fields, refuses to
run if an internal one (Internal context, Ownership, proof assets, restrictions)
is named, and leaves out records whose `work_page.published` is not true.

The manifest records both the master's version and a sha256 of the master file,
so an in-place edit with no version bump is caught too — that has happened more
than once.

## Context files — canonical source and read rules

`docs/context/` is a **symlink to a local clone of `434media/434-context`**, the private repository that is the canonical governing store. Files read through it are live and authoritative — they are the clone's working tree, so pull it before relying on the master. It is gitignored and never committed. (The Google shared drive this content came from is a frozen archive as of September 17, 2026, and is not a source.)

### Paths

| What | Path |
|---|---|
| Master Contextual Document | `docs/context/00 Governing/434_MEDIA_Master_Contextual_Document_v2_0_Locked.md` |
| Implementation Decisions Register | `docs/context/00 Governing/434_MEDIA_Master_Document_Implementation_Decisions_Register.md` |
| Pricing Architecture | `docs/context/00 Governing/434_Pricing_Architecture.md` |
| Process Log & SOP | `docs/context/00 Governing/434_Process_Log_and_SOP.md` |
| Display and Design Standard | `docs/context/00 Governing/434_Display_and_Design_Standard.md` — the only source; not copied into this repo. See [docs/standards/README.md](docs/standards/README.md) |
| Visual System (434's own brand) | `docs/context/07 Visual System/` — read `source/434-visual-system-final-spec.md` first |
| Engagement Handoff (historical) | `docs/context/00 Governing/HANDOFF.md` |
| Voice router | `docs/context/01 Voice System/00-VOICE-ROUTER.md` |
| Brand voice | `docs/context/01 Voice System/01-434-MEDIA-BRAND-VOICE.md` |
| Founder voice | `docs/context/01 Voice System/02-MARCOS-RESENDEZ-FOUNDER-VOICE.md` |
| Build-inbox overlay | `docs/context/01 Voice System/03-BUILD-INBOX-VOICE-OVERLAY.md` |
| Outbound overlay | `docs/context/01 Voice System/04-OUTBOUND-VOICE-OVERLAY.md` |
| Founder bios | `docs/context/02 Founder/` |
| Build brief, generated ICP, sync script | `docs/context/04 Build/` |

Paths contain spaces. Quote them.

### Rules

**Write your task's records to 434-context yourself: through a branch, never through this symlink.** The executor doing a task is its designated writer, whichever agent it is. That includes Claude Code, and it includes the governing records of that work: the run log and the process-log or build-sequence entry. That is 434-context's own rule ("one designated writer per task … agent-neutral"; founder, 2026-10-16). Make the change in a separate worktree of `~/434-context` on a branch, commit as that repo's `CLAUDE.md` says, and open a pull request there. The founder's merge is the approval. Do not hand the logging to another thread or session.

What stays the same:
- `docs/context/` itself is a read path. It is the `~/434-context` main checkout, so never edit files through it. Leave it clean and on `main`.
- Changes to the master, the register or a standard still need the founder's direction first (434-context `CLAUDE.md`, "Authority").
- Generated website artifacts go into this repo (`lib/`, `scripts/`), not under `docs/context/`.

**Report the version before relying on the master.** Read its header and state the version you are working from. If it is not the version you were told to expect, **stop and say so.** Do not search the filesystem for another copy, do not check Downloads or backup folders, and do not proceed against an older one. There is exactly one canonical source and it is reached through this symlink.

**If `docs/context/` is missing or empty**, the context repo is not cloned or the symlink is broken. Stop and report it. Never fall back to another copy.

**Section 1 definitions and Section 4 brand names are verbatim.** Never reword, shorten, or split them. Correct spellings, one word: **MilCityUSA**, **VemosVamos**, **TXMX Boxing**, **Salute to Troops**, **AMPD Project**, **¿Qué es SDOH?**, **AIM Health R&D Summit**, **OVERDRIVE**. **This governs display text only** — see the identifier rule below before renaming anything. `"Vemos Vamos"` two-word is a TypeScript union member and a stored Firestore value in 22 files; renaming those breaks live CRM data.

**The brand motto is verbatim, in two forms (Section 1.4).** Neither may be reworded, recapitalized, or re-spaced. Plain **`Actions Speak Louder`** wherever the motto is parsed rather than seen — structured data, `slogan` fields, metadata, alt text. Styled **`Actions.Speak.Louder`** for visual display. The motto is not a definition and never substitutes for the Section 1.1 canonical company definition; it may appear alongside it. It is not a claim of results and must not be extended into one.

**The master governs display names, not identifiers.** Slugs, database keys, TypeScript union members, storage paths, and analytics labels are separate from public display text and are not renamed to match the master. If changing a display string would force a change to a type member or a stored value, stop and report rather than cascading.

**Never resolve a master/codebase conflict by changing the master.** Report it.

**Never position 434 MEDIA as an AI consultant, technical agency, or white-label provider** (master Section 2). Never quote gates, rates, target ranges, or internal pricing to anything client-facing.

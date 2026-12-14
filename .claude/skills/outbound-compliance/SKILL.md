---
name: outbound-compliance
description: Required checks before any surface sends email or adds contacts to an outbound audience — jurisdiction exclusion, suppression, unsubscribe, consent, and send-ledger dedupe. Use when building a broadcast, sequence, drip, prospecting export, or any new path that emails a person.
---

# Outbound compliance

This is a code convention: which module enforces each check, and how to wire
it. The policy behind the checks is not restated here. Outbound eligibility
and jurisdiction are master 5.3, read through `docs/context`, and that is the
only place they are written down. Every check already exists as a module — the
failure mode is a new surface that forgets to call one, not a missing
primitive. Wire them all before the first send.

## 1. Jurisdiction

Where cold outreach may go is master 5.3. In code, its single source is the US
allow-list, which fails closed (blank or unknown country is blocked):

```ts
import { isColdOutreachAllowed, isColdLocationAllowed, coldOutreachGateForLead } from "@/lib/prospecting/scorer"
```

`lib/prospecting/scorer.ts` is the single source of truth. Never re-list
countries in a new file. Every cold path gates on it, and all must stay:

- The **prospecting translator** drops non-US locations from Apollo filters.
- The **scorer** excludes a candidate with any non-US or unreadable country.
- The **approval** boundary captures a lead only once its country reads as the
  United States, and stamps it on the lead.
- **send-outreach**, **sequence enrolment/resume** and **every sequence step**
  call `coldOutreachGateForLead`. Cold is the lead's `source`
  (`COLD_LEAD_SOURCES`: prospected, partner); warm and inbound leads pass
  ungated. The lead PATCH route refuses edits that would get around the gate
  (`coldGateEditRefusal`).

`EXCLUDED_COUNTRIES` is not the cold gate; it serves only the brand-book share
and the Meta Pixel.

A model-suggested country (e.g. from lead research) is review-only. Never
auto-apply it to a lead record — the compliance gate depends on that field
being human-confirmed.

## 2. Suppression

```ts
import { isSuppressed, getSuppressedEmails } from "@/lib/firestore-suppression"
```

Check before sending. For a batch, pull `getSuppressedEmails()` once into a Set
rather than calling `isSuppressed()` per recipient. Bounces and complaints add
to suppression — treat it as permanent.

## 3. Unsubscribe

Every marketing send needs a working unsubscribe link. Tokens are HMAC-signed:

```ts
import { unsubscribeUrl, verifyUnsubscribe } from "@/lib/unsubscribe-token"
```

Generate with `unsubscribeUrl()`, verify with `verifyUnsubscribe()` on the
receiving route. Don't hand-roll a link with a raw email in the query string.

## 4. Ledger dedupe

```ts
import { getSentEmails, recordSent } from "@/lib/broadcast-ledger"
```

Keyed by campaign. Prevents double-sends when a run is retried or resumed —
which will happen, because sends are throttled and long-running. Check the
ledger before sending and record immediately after, per recipient.

## 5. Consent

Only send to contacts whose capture path implied consent. A scraped or
Apollo-sourced contact is not a subscriber: it belongs in the leads pipeline
(1:1 rep outreach), not in a broadcast audience. Don't merge prospecting output
into a Mailchimp audience.

## 6. Tags

Marketing tags come from [lib/mailchimp-tags.ts](../../../lib/mailchimp-tags.ts)
only. The app is the sole authoritative writer; inventing a tag string
elsewhere shows up as drift in reconciliation.

## 7. Stop all, immediately before each send

The founder's Stop all switch and the per-path send switches live in
`crm_meta/agent_controls`. Read them uncached, immediately before each send,
not once per batch:

```ts
import { readAgentControls, sendAllowed } from "@/lib/agent/controls"
```

An unreadable switch reads as stopped. A new send path is added to the send
paths the switch covers, in the founder's lane, in the same pull request.

## 8. Secure by default

The checklist is 434-context's Contributor Standard §12. For a send path:

- every gate above fails closed: an unreadable suppression list, consent
  record, country or switch stops that recipient, never "proceed";
- the path and its gates join the founder's lane in `.github/CODEOWNERS` in
  the same pull request (lane 2: anything that sends);
- an agent-callable send maps to a capability-register line that needs the
  founder's yes (a send to people);
- credentials are read by name at the point of use, never logged;
- the tests include a refusal: a suppressed, unsubscribed, non-US cold or
  stopped recipient gets nothing.

## Before shipping

- [ ] Cold sends gated on the US allow-list (`coldOutreachGateForLead` / `isColdOutreachAllowed`)
- [ ] Stop all and the path's send switch read immediately before each send; unreadable means stopped
- [ ] Every gate fails closed, with a test for each refusal
- [ ] The path is in the founder's lane in `.github/CODEOWNERS`
- [ ] Suppression checked
- [ ] Unsubscribe link present and verified end-to-end
- [ ] Ledger dedupe on both read and write
- [ ] Consent basis holds for every recipient
- [ ] Throttled — no unbounded parallel send loop
- [ ] Dry-run first; the broadcast script gates real sends behind `--apply`

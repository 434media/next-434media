---
name: connector-sample
description: An invented skill for the connector tests. It greets a made-up visitor by following its procedure file. Use only in tests.
allowed-tools: read_skill_file
metadata:
  owner: Test Owner
  version: "0.3.1"
  required-files: "references/sop.md references/MANIFEST.md"
---

# Connector sample

**The procedure is `references/sop.md`, and it is not restated here.** Read these in order, every time:

1. `references/MANIFEST.md`: the SOP version.
2. `references/sop.md`: the whole procedure.

When the visitor asks for the long form, read `references/long-form.md`. The reply follows `assets/reply-template.md`.
Check the greeting with `scripts/check.py` before replying.

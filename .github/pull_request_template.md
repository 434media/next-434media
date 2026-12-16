<!--
Fill every line; write "none" where it does not apply. This checklist is 434 build sequence V1 item 2.
The lanes are in .github/CODEOWNERS; until the rulesets are in force, every merge waits for the founder.
-->

## What and why

<!-- One or two sentences. The build-sequence item or register entry this serves. -->

## Checklist

- [ ] **Run log:** <!-- link to the 434-context run log, or the 434-context pull request that adds it -->
- [ ] **Documents touched:** <!-- canon, standards, SOPs, CLAUDE.md, README, or "none" -->
- [ ] **New email address in code:** <!-- none, or which, and why it is on scripts/personal-data/allowlist.json -->
- [ ] **New secret or environment variable:** <!-- none, or Key, Type and Environments; the value is never written here -->
- [ ] **New data store:** <!-- none, or the Firestore collection, bucket or service, and its System Map row -->
- [ ] **Lane:** <!-- 1 rules, 2 sensitive (sign-in, money, secrets, sends or posts), 3 seen by people, 4 everything else -->
- [ ] **Preview:** <!-- link, and what to look at; or why there is nothing to see -->
- [ ] **Verified:** <!-- the checks run, and what only production can show -->

## Secure by default

<!-- Contributor Standard 0.6, section 12 (434-context, 06 Standards). Answer each line; "n/a" with a reason is an
answer. A "no" is fixed before merge. -->

- [ ] **Reads filtered by viewer:** <!-- every new read returns only what the caller may see (viewer filter), or "n/a" -->
- [ ] **Guards fail closed:** <!-- what each new guard does when it cannot read its switch, list or secret -->
- [ ] **Capability register line:** <!-- the CAP line for each new tool, script or automation, or "none added" -->
- [ ] **Lane map:** <!-- each new governing or access file's line in .github/CODEOWNERS, or "none added" -->
- [ ] **Secrets by name only:** <!-- confirm no secret value is held, logged, printed or returned -->
- [ ] **Access model:** <!-- who can see, change, send, spend or delete what this adds, and on what condition -->
- [ ] **Authorization test:** <!-- the test that shows who cannot see or change it -->
- [ ] **Protections on:** <!-- any service protection this touches stays on, or the founder's decision and date -->

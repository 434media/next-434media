/**
 * CI runs every test file (To do TSK-45). The verify workflow names each test file by hand, so a new one was easy to
 * leave out: nine were, one of them since September. Every *.test.* file in the repository must be either on a
 * `- run: tsx --test <files>` (or `node --test`) line of a workflow, or left out there on a comment line that says why:
 *
 *     # Not run in CI: <path>: <reason>
 *
 * Only that one-line form counts: not a commented-out line, and not a test inside a longer script, which may be
 * conditional. The staging walkthrough's *.spec.ts files are Playwright's, which finds them by folder.
 * It also holds two rules for the workflows themselves: a tool they fetch is one exact version, and the lanes check wakes
 * on every event that can change its answer.
 * Run: tsx --test lib/__tests__/ci-runs-every-test.test.ts   (needs git)
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(__dirname, "../..")
const WORKFLOWS = join(ROOT, ".github/workflows")

/** The test files a workflow's text runs, and the ones it leaves out, each with its reason. */
function readWorkflow(text: string) {
  const run: string[] = []
  const leftOut: string[] = []
  for (const line of text.split("\n")) {
    const command = /^\s*- run: (?:tsx|node) --test (.+)$/.exec(line)
    if (command) run.push(...command[1].trim().split(/\s+/))
    const exclusion = /^\s*# Not run in CI: (\S+): \S/.exec(line)
    if (exclusion) leftOut.push(exclusion[1])
  }
  return { run, leftOut }
}

/** What is wrong, one line each: a file no workflow accounts for, and an exclusion that no longer holds. */
function problems(files: string[], text: string): string[] {
  const { run, leftOut } = readWorkflow(text)
  return [
    ...files.filter((f) => !run.includes(f) && !leftOut.includes(f)).map((f) => `${f}: no workflow runs it`),
    ...leftOut.filter((f) => !files.includes(f)).map((f) => `${f}: left out of CI, but there is no such file`),
    ...leftOut.filter((f) => run.includes(f)).map((f) => `${f}: left out of CI, but a workflow runs it`),
  ]
}

test("every test file in the repository is run by a workflow, or left out there with a reason", () => {
  // Tracked files and new ones not yet committed, without what .gitignore leaves out (node_modules, .next).
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((f) => /\.test\.\w+$/.test(f) && existsSync(join(ROOT, f)))
  assert.ok(files.length > 100, `git listed only ${files.length} test files, so this would prove nothing`)
  const text = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(join(WORKFLOWS, f), "utf8")).join("\n")
  assert.deepEqual(problems(files, text), [], "add the file to the verify job in .github/workflows/verify-portfolio.yml, or leave it out there with a reason")
})

test("what counts: a run line, for each file it names; not a commented-out line, a conditional script or a bare exclusion", () => {
  const workflow = [
    "      - run: tsx --test a.test.ts b.test.ts",
    "      - run: node --test c.test.mjs",
    "      # - run: tsx --test commented.test.ts",
    "        run: |",
    '          if [ -z "$SECRET" ]; then exit 0; fi',
    "          tsx --test conditional.test.ts",
    "      # Not run in CI: emulator.test.ts: needs the emulator.",
    "      # Not run in CI: bare.test.ts:",
    "      # Not run in CI: gone.test.ts: a reason.",
    "      # Not run in CI: a.test.ts: a reason.",
  ].join("\n")
  const files = ["a", "b", "commented", "conditional", "emulator", "bare"].map((n) => `${n}.test.ts`).concat("c.test.mjs")
  assert.deepEqual(problems(files, workflow), [
    "commented.test.ts: no workflow runs it",
    "conditional.test.ts: no workflow runs it",
    "bare.test.ts: no workflow runs it",
    "gone.test.ts: left out of CI, but there is no such file",
    "a.test.ts: left out of CI, but a workflow runs it",
  ])
})

/** The tools a workflow fetches by name as it runs, outside the lockfile. */
const fetched = (text: string) =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .flatMap((line) => [...line.matchAll(/\b(?:(?:pnpm|npm) (?:add|install|i) (?:-g|--global)|npx|(?:pnpm )?dlx)((?: +-{1,2}[\w-]+)*) +([^\s-]\S*)/g)].map((m) => m[2]))
const unpinned = (text: string) => fetched(text).filter((tool) => !/.@\d+\.\d+\.\d+$/.test(tool))

test("a tool a workflow fetches as it runs is one exact version, so a new release is never picked up unseen", () => {
  assert.deepEqual(unpinned("- run: pnpm add -g tsx\n- run: npx --yes a/b@latest x\n- run: pnpm dlx c@^1.2.3\n# npx d\n- run: npx -y @e/f@1.2.3 go"), ["tsx", "a/b@latest", "c@^1.2.3"])
  const text = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(join(WORKFLOWS, f), "utf8")).join("\n")
  assert.ok(fetched(text).some((tool) => tool.startsWith("tsx@")), "tsx is not among the tools found, so this would prove nothing")
  assert.deepEqual(unpinned(text), [])
})

test("the lanes check wakes on every pull request event that can change its answer, a changed base branch included", () => {
  const trigger = readFileSync(join(WORKFLOWS, "lanes-pr-trigger.yml"), "utf8")
  const types = /^ {4}types: \[(.+)\]$/m.exec(trigger)?.[1].split(", ") ?? []
  assert.deepEqual(types.sort(), ["edited", "opened", "ready_for_review", "reopened", "synchronize"])
})

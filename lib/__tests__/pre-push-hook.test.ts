/**
 * The exposure check before each push (.githooks/pre-push, TSK-130 option B). The hook runs 434-context's
 * check_public_exposure.py through docs/context, which CI does not have, so each case here gives a throwaway clone a
 * stub checker in its place: it records its arguments and fails when told to. What is tested is the hook's own part:
 * where it finds the check, which commits it hands over, the flags it passes, and that a failure refuses the push.
 * The real check on the real seed is 434-context's test (tests/test_scanner_fixtures.py).
 * Run: tsx --test lib/__tests__/pre-push-hook.test.ts   (needs git, bash and python3)
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const HOOK = join(__dirname, "../../.githooks/pre-push")
const CHECK = "05 System of Record/scripts/check_public_exposure.py"

/** A stub of the check: logs its argv (one JSON line per call), prints a path and fails when STUB_FAIL is set. */
const STUB = `#!/usr/bin/env python3
# --paths-only --rev (the hook refuses a check that does not name both)
import json, os, sys
with open(os.environ["STUB_LOG"], "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\\n")
if os.environ.get("STUB_FAIL"):
    print("FAIL  1 occurrence(s):\\n\\n  lib/leak.ts:3")
    sys.exit(1)
print("OK")
`

interface Fixture { dir: string; work: string; remote: string; ctx: string; log: string; git: (...a: string[]) => string }

function fixture(withContext = true): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pre-push-")))
  const work = join(dir, "work")
  const remote = join(dir, "remote.git")
  const ctx = join(dir, "context")
  const log = join(dir, "stub.log")
  execFileSync("git", ["init", "-q", "--bare", remote])
  execFileSync("git", ["init", "-q", "-b", "main", work])
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: work, encoding: "utf8" })
  mkdirSync(join(work, ".githooks"))
  copyFileSync(HOOK, join(work, ".githooks/pre-push"))
  chmodSync(join(work, ".githooks/pre-push"), 0o755)
  writeFileSync(join(work, ".gitignore"), "docs/context\n")
  writeFileSync(join(work, "a.ts"), "export const a = 1\n")
  git("add", "-A")
  git("commit", "-q", "-m", "base")
  git("remote", "add", "origin", remote)
  git("push", "-q", "origin", "main") // before the hook is on
  git("config", "core.hooksPath", ".githooks")
  if (withContext) {
    mkdirSync(join(ctx, "05 System of Record/scripts"), { recursive: true })
    writeFileSync(join(ctx, CHECK), STUB)
    mkdirSync(join(work, "docs"))
    symlinkSync(ctx, join(work, "docs/context"))
  }
  return { dir, work, remote, ctx, log, git }
}

function push(f: Fixture, args: string[], env: Record<string, string> = {}, cwd = f.work) {
  return spawnSync("git", ["push", "origin", ...args], { cwd, encoding: "utf8", env: { ...process.env, STUB_LOG: f.log, ...env } })
}
const calls = (f: Fixture): string[][] =>
  existsSync(f.log) ? readFileSync(f.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
const commit = (f: Fixture, name: string) => {
  writeFileSync(join(f.work, name), `export const x = "${name}"\n`)
  f.git("add", "-A")
  f.git("commit", "-q", "-m", name)
  return f.git("rev-parse", "HEAD").trim()
}

test("each new commit is checked by --rev with --paths-only, and a clean check lets the push through", () => {
  const f = fixture()
  try {
    f.git("checkout", "-q", "-b", "feature")
    const one = commit(f, "one.ts")
    const two = commit(f, "two.ts")
    const r = push(f, ["feature"])
    assert.equal(r.status, 0, r.stderr)
    const got = calls(f)
    assert.deepEqual(got.map((a) => a[a.indexOf("--rev") + 1]).sort(), [one, two].sort(), "both new commits, not main's")
    for (const a of got) {
      assert.equal(a[0], f.work)
      assert.ok(a.includes("--paths-only"))
    }
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test("a hit refuses the push and shows path and line", () => {
  const f = fixture()
  try {
    commit(f, "leak.ts")
    const r = push(f, ["main"], { STUB_FAIL: "1" })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /lib\/leak\.ts:3/)
    assert.match(r.stderr, /pre-push: refused/)
    assert.notEqual(f.git("rev-parse", "HEAD").trim(), execFileSync("git", ["rev-parse", "main"], { cwd: f.remote, encoding: "utf8" }).trim())
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test("a linked worktree, which has no docs/context, uses the main checkout's", () => {
  const f = fixture()
  try {
    const wt = join(f.dir, "wt")
    f.git("worktree", "add", "-q", "-b", "side", wt)
    writeFileSync(join(wt, "side.ts"), "export const s = 1\n")
    execFileSync("git", ["add", "-A"], { cwd: wt })
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "side"], { cwd: wt })
    const r = push(f, ["side"], {}, wt)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(calls(f).length, 1)
    assert.equal(calls(f)[0][0], wt, "the worktree's own commit, checked against the worktree")
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test("no docs/context anywhere: a notice, and the push goes through", () => {
  const f = fixture(false)
  try {
    commit(f, "plain.ts")
    const r = push(f, ["main"])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /exposure check did not run/)
    assert.equal(calls(f).length, 0)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test("a check older than --paths-only refuses the push rather than run", () => {
  const f = fixture()
  try {
    writeFileSync(join(f.ctx, CHECK), "import sys\nprint('old')\n")
    commit(f, "any.ts")
    const r = push(f, ["main"])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /predates --paths-only/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test("a branch deletion checks nothing; EXPOSURE_SEED and EXPOSURE_ALLOW reach the check", () => {
  const f = fixture()
  try {
    f.git("checkout", "-q", "-b", "gone")
    commit(f, "g.ts")
    assert.equal(push(f, ["gone"]).status, 0)
    const before = calls(f).length
    assert.equal(push(f, [":gone"]).status, 0)
    assert.equal(calls(f).length, before, "deleting a branch publishes nothing")
    commit(f, "h.ts")
    assert.equal(push(f, ["gone"], { EXPOSURE_SEED: "/seed", EXPOSURE_ALLOW: "/allow.json" }).status, 0)
    const last = calls(f).at(-1)!
    assert.deepEqual(last.slice(last.indexOf("--seed"), last.indexOf("--seed") + 4), ["--seed", "/seed", "--allow", "/allow.json"])
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

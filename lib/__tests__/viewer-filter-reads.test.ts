/**
 * Offline. Reads that answer a person go through the viewer filter (TSK-114, design G; Security Policy 10.2, "decides
 * access: viewer filters").
 *
 * Visibility (lib/core-model/visibility.ts) is applied in the read layer: getVisibleCoreView, filterViewFor,
 * visibleOnly and canSee. The store underneath (lib/firestore-people, -activities, -organizations, the core store and
 * getCoreView) returns every record, restricted and private ones included. A route, a connector tool, an Ask tool or a
 * server action that reads the store directly answers its caller with records the caller may not see, unless it
 * applies the filter itself.
 *
 * So every file in scope that calls an unfiltered read must also call a viewer helper, or be listed in ALLOWED with
 * the reason it needs no filter. A new unfiltered read fails this test until someone filters it or explains it here,
 * in a pull request the founder reviews (lane 1). An ALLOWED entry that no longer reads the store, or now filters,
 * fails too, so the list stays exact. The test reads source text: a file that calls a helper once passes even if
 * another of its reads is unfiltered, so a reviewer still reads the diff.
 *
 * Not yet in scope: crm_tasks, which joins when its own viewer filter lands (TSK-113).
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { canSee } from "../core-model/visibility"

const ROOT = join(__dirname, "..", "..")
const SCOPE = ["app/api", "lib/connector-434", "lib/ask"]

/** A module whose reads return every record, whatever the caller may see. */
const UNFILTERED_MODULE = /(?:^|\/)(?:core-model\/read|core-model\/firestore-store|firestore-people|firestore-activities|firestore-organizations)$/
const UNFILTERED_CALL =
  /\b(getCoreView|listPeople|getPerson|findPersonByEmail|findPersonByResourceName|listActivities|getActivity|listTriage|getTriage|listOrganizations|getOrganization|findOrganizationByDomain|findOrganizationByName)\s*\(/
const VIEWER_HELPER = /\b(getVisibleCoreView|rebuildVisibleCoreView|filterViewFor|visibleOnly|canSee)\s*\(/
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*)["']([^"']+)["']/g

/** Files that read the store without the filter, and why that is right. Keyed by path from the repository root. */
const ALLOWED: Record<string, string> = {}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return n === "__tests__" || n === "node_modules" ? [] : walk(p)
    return /\.(ts|tsx)$/.test(n) ? [p] : []
  })
}

/** Whether a file opens with the "use server" directive, after any leading comments. A scan, not a regex: linear time. */
function opensWithUseServer(src: string): boolean {
  let s = src.trimStart()
  for (;;) {
    if (s.startsWith("//")) {
      const end = s.indexOf("\n")
      if (end < 0) return false
      s = s.slice(end + 1).trimStart()
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/", 2)
      if (end < 0) return false
      s = s.slice(end + 2).trimStart()
    } else break
  }
  return s.startsWith('"use server"') || s.startsWith("'use server'")
}

/** Server actions anywhere under app/ and lib/: a file that opens with "use server". */
function serverActions(): string[] {
  return [...walk(join(ROOT, "app")), ...walk(join(ROOT, "lib"))].filter((p) => opensWithUseServer(readFileSync(p, "utf8")))
}

function inScope(): string[] {
  const set = new Set([...SCOPE.flatMap((d) => walk(join(ROOT, d))), ...serverActions()])
  return [...set].map((p) => relative(ROOT, p).split(sep).join("/")).sort()
}

function importsUnfiltered(src: string): boolean {
  for (const m of src.matchAll(SPECIFIER)) if (UNFILTERED_MODULE.test(m[1].replace(/^@\//, ""))) return true
  return false
}

type Read = { file: string; unfiltered: boolean; filtered: boolean }
const READS: Read[] = inScope().map((file) => {
  const src = readFileSync(join(ROOT, file), "utf8")
  return { file, unfiltered: importsUnfiltered(src) && UNFILTERED_CALL.test(src), filtered: VIEWER_HELPER.test(src) }
})

test("the scan finds the reads it is meant to judge", () => {
  assert.ok(READS.length > 100, `only ${READS.length} files in scope`)
  assert.ok(READS.filter((r) => r.unfiltered).length >= 3, "no unfiltered store reads found: the patterns are stale")
})

test("every unfiltered read in a route, connector, Ask tool or server action applies the viewer filter", () => {
  const offenders = READS.filter((r) => r.unfiltered && !r.filtered && !(r.file in ALLOWED)).map((r) => r.file)
  assert.deepEqual(offenders, [], "filter the read (lib/core-model/visibility.ts), or list the file in ALLOWED with a reason")
})

test("every ALLOWED entry is a live unfiltered read with a reason", () => {
  const byFile = new Map(READS.map((r) => [r.file, r]))
  for (const [file, reason] of Object.entries(ALLOWED)) {
    const r = byFile.get(file)
    assert.ok(r, `${file}: not in scope; remove the entry`)
    assert.ok(r.unfiltered && !r.filtered, `${file}: no longer an unfiltered read; remove the entry`)
    assert.ok(reason.length > 10, `${file}: give a reason`)
  }
})

test("the patterns see a filtered read and an unfiltered one", () => {
  const unfiltered = `import { firestoreCoreStore } from "@/lib/core-model/firestore-store"\nawait firestoreCoreStore.getPerson(id)`
  assert.ok(importsUnfiltered(unfiltered) && UNFILTERED_CALL.test(unfiltered) && !VIEWER_HELPER.test(unfiltered))
  const dynamic = `const { getPerson } = await import("../firestore-people")\nconst p = await getPerson(id)\nif (!canSee(p, viewer)) return`
  assert.ok(importsUnfiltered(dynamic) && VIEWER_HELPER.test(dynamic))
  assert.ok(!importsUnfiltered(`import { getPerson } from "@/lib/firestore-crm"`))
})

test("the server-action scan reads the directive after leading comments, and nothing else", () => {
  assert.ok(opensWithUseServer(`// a note\n/* a block\n */\n"use server"\nexport async function x() {}`))
  assert.ok(opensWithUseServer(`'use server'`))
  assert.ok(!opensWithUseServer(`import x from "y"\n"use server"`))
  assert.ok(!opensWithUseServer(`/* never closed "use server"`))
})

test("adding a person whose email is on file names them only to a viewer who may see them, restricted included", () => {
  // Found while building this test (TSK-114): the duplicate check named a restricted Person to any admin.
  const src = readFileSync(join(ROOT, "app/api/admin/core/people/route.ts"), "utf8")
  const dedupe = src.slice(src.indexOf("findPersonByEmail("))
  const guard = dedupe.indexOf("if (!canSee(existing, viewer))")
  const named = dedupe.indexOf("already belongs to ${existing.name}")
  assert.ok(guard > 0 && named > guard, "the name is given only after canSee(existing, viewer)")
  assert.equal(canSee({ visibility: "restricted" }, { role: "crm_only" }), false)
  assert.equal(canSee({ visibility: "restricted" }, { role: "full_admin" }), true)
  assert.equal(canSee({ relationship: "personal" }, { role: "full_admin", superAdmin: true }), false)
})


/**
 * The base ICP from Firestore (TSK-130): lib/firestore-icp-base.ts and lib/prospecting/icp-context.ts.
 *
 * - A row holding the bundled file's text gives the translator byte-identical context, so the switch changes no prompt
 *   and the prompt cache stays warm.
 * - A read error stops the search; a row with no text stops it too.
 * - A missing document falls back to the bundled file (transitional: the pull request that deletes the file removes it).
 * - The row is cached for 30 seconds, as the cohorts are.
 * - The collection is internal, and the staging seed writes an invented ICP, not 434's.
 *
 * Fakes stand in for Firestore; nothing here reaches a database or a model.
 * Run: tsx --test lib/__tests__/icp-base-firestore.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { getIcpBase, invalidateIcpBase, ICP_BASE_DOC, type IcpBaseStore } from "../firestore-icp-base"
import { icpContext, readBundledIcpBase, readIcpBaseWithSource } from "../prospecting/icp-context"
import { isReadable } from "../sor/visibility"
import { buildStagingSeed, SEED_ICP_BASE_TEXT } from "../staging/seed"
import { CRM_COLLECTIONS } from "../../types/crm-types"

/** A one-document store: returns `doc` for icp_base/base, counts reads, or fails when told to. */
function store(doc: Record<string, unknown> | null, fail?: Error) {
  const seen = { gets: 0, paths: [] as string[] }
  const s: IcpBaseStore = {
    collection: (name) => ({
      doc: (id) => ({
        get: async () => {
          seen.gets++
          seen.paths.push(`${name}/${id}`)
          if (fail) throw fail
          return { exists: doc !== null, data: () => doc ?? undefined }
        },
      }),
    }),
  }
  return { s, seen }
}

/** What 434-context's seed row holds: the file without its leading HTML comment, byte for byte. */
const fileText = () =>
  readFileSync(join(__dirname, "../prospecting/icp-base.md"), "utf8").replace(/^<!--[\s\S]*?-->\n/, "")

test("a row holding the file's text gives byte-identical context, read from icp_base/base", async () => {
  invalidateIcpBase()
  const { s, seen } = store({ key: ICP_BASE_DOC, text: fileText(), source: "434-context seed/icp_base.json" })
  const fromFirestore = await icpContext([], () => getIcpBase(s))
  const fromFile = await icpContext([], async () => null)
  assert.equal(fromFirestore.source, "firestore")
  assert.equal(fromFile.source, "bundled file")
  assert.equal(Buffer.compare(Buffer.from(fromFirestore.context), Buffer.from(fromFile.context)), 0, "byte-identical")
  assert.deepEqual(seen.paths, [`${CRM_COLLECTIONS.ICP_BASE}/${ICP_BASE_DOC}`])
  assert.equal(await readBundledIcpBase(), fileText())
})

test("a read error throws, so the search stops before Apollo; a row with no text throws too", async () => {
  invalidateIcpBase()
  const down = store(null, new Error("UNAVAILABLE"))
  await assert.rejects(icpContext([], () => getIcpBase(down.s)), /UNAVAILABLE/)
  invalidateIcpBase()
  const empty = store({ key: ICP_BASE_DOC, text: "  " })
  await assert.rejects(readIcpBaseWithSource(() => getIcpBase(empty.s)), /icp_base\/base has no text/)
  invalidateIcpBase()
  const wrongType = store({ key: ICP_BASE_DOC, text: 42 })
  await assert.rejects(readIcpBaseWithSource(() => getIcpBase(wrongType.s)), /has no text/)
})

test("transitional: a missing document falls back to the bundled file", async () => {
  invalidateIcpBase()
  const missing = store(null)
  const got = await readIcpBaseWithSource(() => getIcpBase(missing.s))
  assert.equal(got.source, "bundled file")
  assert.equal(got.text, fileText())
})

test("the row is cached for 30 seconds, a missing document included", async () => {
  invalidateIcpBase()
  const { s, seen } = store({ key: ICP_BASE_DOC, text: "invented" })
  await getIcpBase(s)
  await getIcpBase(s)
  assert.equal(seen.gets, 1)
  invalidateIcpBase()
  const missing = store(null)
  assert.equal(await getIcpBase(missing.s), null)
  assert.equal(await getIcpBase(missing.s), null)
  assert.equal(missing.seen.gets, 1)
  invalidateIcpBase()
})

test("icp_base is internal, and the staging seed writes an invented ICP to it", () => {
  assert.equal(isReadable(CRM_COLLECTIONS.ICP_BASE, "public"), false)
  assert.equal(isReadable(CRM_COLLECTIONS.ICP_BASE, "internal"), true)
  const docs = buildStagingSeed({ origin: "https://preview.example.com" }).filter((d) => d.collection === CRM_COLLECTIONS.ICP_BASE)
  assert.equal(docs.length, 1)
  assert.equal(docs[0].id, ICP_BASE_DOC)
  assert.equal(docs[0].data.text, SEED_ICP_BASE_TEXT)
  assert.equal(docs[0].data.seed, "staging-seed")
  assert.notEqual(SEED_ICP_BASE_TEXT, fileText())
  // Not one line of 434's ICP in the invented one. Headings aside: the invented ICP keeps the real one's section
  // heading that lib/prospecting/industry-tags.ts names, so a preview reads the same shape.
  const prose = (t: string) => t.split("\n").map((l) => l.trim()).filter((l) => !l.startsWith("#") && l.replace(/[-\s]/g, "").length > 12)
  const real = new Set(prose(fileText()))
  for (const line of prose(SEED_ICP_BASE_TEXT)) assert.equal(real.has(line), false, "a line of the real ICP")
})

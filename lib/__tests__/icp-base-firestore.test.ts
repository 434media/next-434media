/**
 * The base ICP from Firestore (TSK-130): lib/firestore-icp-base.ts and lib/prospecting/icp-context.ts.
 *
 * - A row's text is the base of the translator's context, byte for byte, so the prompt cache keys on the seed's text.
 * - A read error stops the search; a row with no text stops it too.
 * - A missing document stops it as well: the bundled file it replaced is deleted, so there is nothing to fall back to.
 * - The row is cached for 30 seconds, as the cohorts are.
 * - The collection is internal, and the staging seed writes an invented ICP, not 434's.
 *
 * Fakes stand in for Firestore; nothing here reaches a database or a model.
 * Run: tsx --test lib/__tests__/icp-base-firestore.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { getIcpBase, invalidateIcpBase, ICP_BASE_DOC, type IcpBaseStore } from "../firestore-icp-base"
import { ICP_BASE_MISSING, icpContext, readIcpBaseWithSource, renderCohorts } from "../prospecting/icp-context"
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

/** An invented base ICP, with a trailing newline and a non-ASCII character, as a seed row's text can have. */
const INVENTED = "# Invented base ICP\n\n## Industries (positive signals)\n\n- Café chains — invented\n"

test("a row's text is the context's base, byte for byte, read from icp_base/base", async () => {
  invalidateIcpBase()
  const { s, seen } = store({ key: ICP_BASE_DOC, text: INVENTED, source: "434-context seed/icp_base.json" })
  const got = await icpContext([], () => getIcpBase(s))
  assert.equal(got.source, "firestore")
  const expected = `${INVENTED}\n\n---\n\n${renderCohorts([])}\n`
  assert.equal(Buffer.compare(Buffer.from(got.context), Buffer.from(expected)), 0, "byte-identical")
  assert.deepEqual(seen.paths, [`${CRM_COLLECTIONS.ICP_BASE}/${ICP_BASE_DOC}`])
  invalidateIcpBase()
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

test("a missing document stops the search: there is no bundled file to fall back to", async () => {
  invalidateIcpBase()
  const missing = store(null)
  await assert.rejects(icpContext([], () => getIcpBase(missing.s)), (e: Error) => e.message === ICP_BASE_MISSING)
  assert.equal(existsSync(join(process.cwd(), "lib/prospecting/icp-base.md")), false, "the bundled file is gone")
  invalidateIcpBase()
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
  // The invented ICP keeps the section heading lib/prospecting/industry-tags.ts names, so a preview reads the same
  // shape. That it shares no text with 434's ICP is checked where the real text is: 434-context's exposure check
  // fails any file here that shares a run of it (its moved-text rule), before each push and daily.
  assert.ok(SEED_ICP_BASE_TEXT.includes("## Industries (positive signals)"))
  assert.ok(SEED_ICP_BASE_TEXT.startsWith("# Base ICP (staging, invented)"))
})

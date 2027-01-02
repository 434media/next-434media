/**
 * Every spelling of the SDOH address lands on a page that exists, in one step. /fr/sdoh and /EN/sdoh used to send the
 * visitor back to the same address forever.
 *
 * Run: npx tsx --test lib/__tests__/sdoh-address.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { NextRequest } from "next/server"
import { proxy } from "../../proxy"

const landing = (path: string) => {
  const location = proxy(new NextRequest(`https://www.example.com${path}`)).headers.get("location")
  return location ? new URL(location).pathname : null
}

const MOVES: Record<string, string> = {
  "/fr/sdoh": "/en/sdoh",
  "/de/SDOH": "/en/sdoh",
  "/EN/sdoh": "/en/sdoh",
  "/EN/SDOH": "/en/sdoh",
  "/en/SDOH": "/en/sdoh",
  "/ES/sdoh": "/es/sdoh",
  "/es/SDOH": "/es/sdoh",
  "/sdoh": "/en/sdoh",
}

for (const [from, to] of Object.entries(MOVES)) {
  test(`${from} goes to ${to}, which stays put`, () => {
    assert.equal(landing(from), to)
    assert.equal(landing(to), null)
  })
}

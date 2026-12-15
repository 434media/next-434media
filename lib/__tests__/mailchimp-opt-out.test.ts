/**
 * The opt-out write-back to Mailchimp (lib/mailchimp-opt-out.ts): the request it sends, what each answer means, the
 * hourly retry, and that no route hides Node's `process` (the cause of the 2026-06-02 to 2026-12-15 gap, when the
 * unsubscribe link's own `process` function made `process.env` throw and the opt-out never reached Mailchimp).
 * Offline: a fake fetch, no Firestore.
 * Run: tsx --test lib/__tests__/mailchimp-opt-out.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import {
  optOutOutcomeFor,
  optOutSettled,
  optedInAfter,
  syncOptOuts,
  writeOptOutToMailchimp,
  type OptOutOutcome,
} from "../mailchimp-opt-out"

const KEY = "0123456789abcdef-us22"
const AUD = "aud123"

function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    const saved: Record<string, string | undefined> = {}
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k]
      if (env[k] === undefined) delete process.env[k]
      else process.env[k] = env[k]
    }
    try {
      await fn()
    } finally {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  }
}

const configured = { MAILCHIMP_API_KEY: KEY, MAILCHIMP_AUDIENCE_ID_434MEDIA: AUD, MAILCHIMP_AUDIENCE_ID: undefined }

test("answers: 2xx unsubscribed, 404 no member, other 4xx refused, 401/403/429/5xx retried", () => {
  assert.equal(optOutOutcomeFor(200), "unsubscribed")
  assert.equal(optOutOutcomeFor(204), "unsubscribed")
  assert.equal(optOutOutcomeFor(404), "not-member")
  assert.equal(optOutOutcomeFor(400), "refused")
  for (const s of [401, 403, 429, 500, 503]) assert.equal(optOutOutcomeFor(s), "failed", String(s))
  for (const o of ["unsubscribed", "not-member", "resubscribed", "refused"]) assert.equal(optOutSettled(o), true, o)
  for (const o of ["failed", "not-configured", undefined, null, ""]) assert.equal(optOutSettled(o), false, String(o))
})

test(
  "sends one PATCH to the member, status unsubscribed, with the key as Bearer",
  withEnv(configured, async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    const outcome = await writeOptOutToMailchimp("  Someone+Test@Example.com ", fake)
    assert.equal(outcome, "unsubscribed")
    assert.equal(calls.length, 1)
    const hash = createHash("md5").update("someone+test@example.com").digest("hex")
    assert.equal(calls[0].url, `https://us22.api.mailchimp.com/3.0/lists/${AUD}/members/${hash}`)
    assert.equal(calls[0].init.method, "PATCH")
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { status: "unsubscribed" })
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`)
  }),
)

test(
  "an error answer is returned, not swallowed; a thrown request is failed",
  withEnv(configured, async () => {
    const answer = (status: number) => (async () => new Response("{}", { status })) as unknown as typeof fetch
    assert.equal(await writeOptOutToMailchimp("a@example.com", answer(404)), "not-member")
    assert.equal(await writeOptOutToMailchimp("a@example.com", answer(400)), "refused")
    assert.equal(await writeOptOutToMailchimp("a@example.com", answer(401)), "failed")
    assert.equal(await writeOptOutToMailchimp("a@example.com", answer(503)), "failed")
    const thrower = (async () => {
      throw new TypeError("network")
    }) as unknown as typeof fetch
    assert.equal(await writeOptOutToMailchimp("a@example.com", thrower), "failed")
  }),
)

test(
  "no key or no audience: not-configured, and nothing is sent",
  withEnv({ MAILCHIMP_API_KEY: undefined, MAILCHIMP_AUDIENCE_ID_434MEDIA: AUD, MAILCHIMP_AUDIENCE_ID: undefined }, async () => {
    let sent = 0
    const fake = (async () => {
      sent++
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    assert.equal(await writeOptOutToMailchimp("a@example.com", fake), "not-configured")
    process.env.MAILCHIMP_API_KEY = KEY
    delete process.env.MAILCHIMP_AUDIENCE_ID_434MEDIA
    assert.equal(await writeOptOutToMailchimp("a@example.com", fake), "not-configured")
    assert.equal(sent, 0)
  }),
)

test("a confirmed subscription after the opt-out is a later choice; anything else is not", () => {
  const since = "2026-07-01T00:00:00.000Z"
  assert.equal(optedInAfter({ status: "subscribed", timestamp_opt: "2026-08-01T00:00:00+00:00" }, since), true)
  assert.equal(optedInAfter({ status: "subscribed", timestamp_opt: "2026-06-01T00:00:00+00:00" }, since), false)
  assert.equal(optedInAfter({ status: "pending", timestamp_opt: "2026-08-01T00:00:00+00:00" }, since), false)
  assert.equal(optedInAfter({ status: "subscribed", timestamp_opt: "" }, since), false)
  assert.equal(optedInAfter({ status: "subscribed", timestamp_opt: "2026-08-01T00:00:00+00:00" }, ""), false)
  assert.equal(optedInAfter(null, since), false)
})

test(
  "a retry reads the member first: re-subscribed since is left alone, otherwise the opt-out is written",
  withEnv(configured, async () => {
    const since = "2026-07-01T00:00:00.000Z"
    const run = async (member: Record<string, string> | null, readStatus = 200) => {
      const methods: string[] = []
      const fake = (async (url: string, init: RequestInit) => {
        methods.push(`${init.method ?? "GET"} ${url.includes("?fields=status,timestamp_opt") ? "read" : "member"}`)
        if ((init.method ?? "GET") === "GET") return new Response(JSON.stringify(member), { status: readStatus })
        return new Response("{}", { status: 200 })
      }) as unknown as typeof fetch
      const outcome = await writeOptOutToMailchimp("a@example.com", fake, { unlessOptedInAfter: since })
      return { outcome, methods }
    }
    assert.deepEqual(await run({ status: "subscribed", timestamp_opt: "2026-08-01T00:00:00+00:00" }), {
      outcome: "resubscribed",
      methods: ["GET read"],
    })
    assert.deepEqual(await run({ status: "subscribed", timestamp_opt: "2026-06-01T00:00:00+00:00" }), {
      outcome: "unsubscribed",
      methods: ["GET read", "PATCH member"],
    })
    assert.deepEqual(await run(null, 404), { outcome: "not-member", methods: ["GET read"] })
    assert.deepEqual(await run(null, 503), { outcome: "failed", methods: ["GET read"] })
  }),
)

test("the hourly retry writes each pending opt-out, records every outcome, and stops at its budget", async () => {
  const outcomes: Record<string, OptOutOutcome> = { "a@example.com": "unsubscribed", "b@example.com": "failed", "c@example.com": "not-member" }
  const recorded: Array<[string, OptOutOutcome]> = []
  const sinces: string[] = []
  let clock = 0
  const deps = {
    pending: async () => ["a@example.com", "b@example.com", "c@example.com", "d@example.com"].map((email, i) => ({ email, since: `t${i}` })),
    write: async (e: string, since: string) => {
      sinces.push(since)
      clock += 10
      return outcomes[e] ?? "unsubscribed"
    },
    record: async (e: string, o: OptOutOutcome) => {
      recorded.push([e, o])
    },
    now: () => clock,
  }
  const r = await syncOptOuts(deps, { budgetMs: 30 })
  assert.deepEqual(r, { pending: 4, written: 3, settled: 2, failed: 1, deferred: 1 })
  assert.deepEqual(recorded, [
    ["a@example.com", "unsubscribed"],
    ["b@example.com", "failed"],
    ["c@example.com", "not-member"],
  ])
  assert.deepEqual(sinces, ["t0", "t1", "t2"])
})

test("a dry run only counts", async () => {
  let writes = 0
  const r = await syncOptOuts(
    {
      pending: async () => [
        { email: "a@example.com", since: "t0" },
        { email: "b@example.com", since: "t1" },
      ],
      write: async () => {
        writes++
        return "unsubscribed"
      },
      record: async () => {},
    },
    { dryRun: true },
  )
  assert.deepEqual(r, { pending: 2, written: 0, settled: 0, failed: 0, deferred: 0 })
  assert.equal(writes, 0)
})

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return n === "node_modules" || n.startsWith(".") ? [] : sourceFiles(p)
    return /\.(ts|tsx)$/.test(n) ? [p] : []
  })
}

test("no module under app/ or lib/ declares its own `process`, which would hide Node's", () => {
  const shadow = /^\s*(export\s+)?(async\s+)?function\s+process\s*\(|^\s*(export\s+)?(const|let|var)\s+process\b/m
  const root = join(__dirname, "..", "..")
  const offenders = ["app", "lib"]
    .flatMap((d) => sourceFiles(join(root, d)))
    .filter((f) => shadow.test(readFileSync(f, "utf8")))
  assert.deepEqual(offenders, [])
})

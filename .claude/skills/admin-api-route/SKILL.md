---
name: admin-api-route
description: Conventions for adding or editing a route under app/api/admin/. Use when creating an admin endpoint, adding auth to a route, or wiring an admin action to Firestore. Covers the requireAdmin gate, error/status contract, cache invalidation, and activity logging.
---

# Admin API routes

Every route under `app/api/admin/` is admin-only and follows the same shape.
There is no shared middleware — each route declares its own gate. Older routes
repeat the plain gate below verbatim; a new handler picks the narrowest guard
that fits (see "Secure by default"), and never invents a variant.

## The gate

```ts
import { getSession, isAuthorizedAdmin } from "@/lib/auth"

async function requireAdmin() {
  const session = await getSession()
  if (!session) return { error: "Unauthorized", status: 401 as const }
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Admin access required", status: 403 as const }
  }
  return { session }
}
```

Called at the top of every handler, before reading params or body:

```ts
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin()
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await ctx.params
  // ...
}
```

`ctx.params` is a Promise in this Next version — always `await` it.

## Status contract

| Status | Meaning |
|---|---|
| 401 | No session |
| 403 | Session exists, not an authorized admin |
| 404 | Record genuinely absent |
| 400 | Caller-supplied input is unusable |
| 502 | Upstream (AI Gateway, Apollo, Mailchimp, Resend) failed |
| 500 | Our persistence failed |

Keep the upstream/persistence split — a rep retrying a 502 is meaningful, a 500
is a bug. Log with a `[METHOD /path]` prefix before returning either.

## Runtime

Routes touching Firebase Admin, Node crypto, or the AI Gateway need:

```ts
export const runtime = "nodejs"
export const maxDuration = 60   // only when calling a model or a slow upstream
```

## After a write

Firestore modules keep a 30s in-memory list cache. A write through a
`lib/firestore-*.ts` helper invalidates it for you; a write issued directly
against `getDb()` does not — prefer the helper.

For anything a human would want a trail of, append an activity event and never
let it fail the request:

```ts
await appendLeadActivity(id, {
  type: "draft_generated",
  actor: auth.session.email,
  detail: "Generated outreach draft",
}).catch(() => {})
```

## Public routes are different

Anything reachable without a session (contact forms, signups, public intake)
goes through `requireHumanRequest()` from `@/lib/botid-guard` instead. Don't use
`requireAdmin` there, and don't leave a public write ungated.

## Secure by default

The checklist is 434-context's Contributor Standard §12; these are its code
conventions. Apply them while writing the route, not after review.

1. **Deny by default, narrowest guard first.** Plain `requireAdmin` admits
   every role, interns included. Use the narrowest guard that fits:
   `requireFounder(where)` (`@/lib/founder-guard`) for founder-only actions,
   `requireFullAdmin()` for destructive, external or paid actions,
   `requireSendCapable()` for anything that sends, and ownership checks for
   own-record edits. A handler left on plain `requireAdmin` must be listed in
   `PLAIN` in `lib/__tests__/admin-route-roles.test.ts` with its reason; that
   file is in the founder's lane, so the founder sees the choice. Every new
   route anywhere under `app/api/` fails that test until it is classified.
2. **Every read checks who is asking.** A handler that returns records passes
   them through the viewer filter (`viewerOf(session)` from
   `@/lib/core-model/route-helpers`, then `filterViewFor` from
   `@/lib/core-model/view-filter`), or a store helper that takes the viewer. Never return an unfiltered list "because the page
   only shows some of it".
3. **Guards fail closed.** If the gate, a switch, a roster entry or an
   allow-list cannot be read, refuse (403 or 503). A `catch` that returns the
   permissive value is a defect.
4. **State changes are never GET,** and a public POST checks its origin
   (`@/lib/request-origin`) and the bot check (`@/lib/botid-guard`).
5. **Secrets are named, never held.** Read a credential with `process.env.NAME`
   at the point of use. Never log, return or echo one, and never add a
   fallback value.
6. **A sensitive path joins the lane map in the same pull request.** If the
   route signs in, decides access, holds a secret, moves money, sends or
   posts, add its path to `.github/CODEOWNERS` in the founder's lane
   (434-context Security Policy §10.2). Unsure means owned.
7. **An agent-callable action maps to a register line.** If an agent, the Ask
   panel or the 434 connector can call the route, name the capability-register
   line (`04 Build/434_Capability_Register.md` in 434-context) in the pull
   request; an action with no line gets one first. A route never writes to a
   security layer: the lane map, the Agents page switches, skill pins, roles,
   or a secret.
8. **Ship an authorization test.** Beside the test that the right caller
   succeeds, a test that a caller who may not see or change this gets 401 or
   403, and that a read returns nothing it should not.

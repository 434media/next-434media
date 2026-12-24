import { createPublicKey, verify as verifySignature, type JsonWebKey } from "node:crypto"
import type { AuthInfo } from "@modelcontextprotocol/server"
import type { AdminRole } from "./auth"

/**
 * Verifies the OAuth access token ChatGPT (Smartie) presents to the publisher MCP connector.
 *
 * Reuses Polí's working sign-in design (cos-crm-pilot, lib/cos-pilot/mcp-verifier.ts): Auth0 is the
 * authorization server and ChatGPT is a manually registered public PKCE client. Every request, fail-closed:
 *  1. `Authorization: Bearer <JWT>`; header `alg` RS256 only, key chosen by `kid` from the issuer's JWKS;
 *  2. RSA-SHA256 signature, exact `iss`, exact `aud`, `exp` required and `nbf` when present with ZERO clock
 *     tolerance, `sub` and `iat` required;
 *  3. `azp` (and `client_id`, if present) equals the configured client id, or, for a connector configured with a client
 *     list (the 434 connector: one client per assistant vendor; founder, 2026-11-30, "approve A, B and C"), one of them;
 *  4. capabilities only from the space-delimited `scope` claim (owned-meta:read|write|publish); none → refused;
 *  5. identity only from the exact `sub` in the configured caller map — never from an email claim; a `slack-only:` `sub`
 *     is refused before the map is read, because that entry opens Slack only (Connector SOP §3, "The Slack-only path");
 *  6. the mapped email then passes the existing admin gate (authorizeAdminSignIn) and must hold a send-capable
 *     role, exactly like the admin publisher route.
 * Implemented with node:crypto rather than jose so no dependency is added; the checks match the pilot's
 * jose 4.15.9 jwtVerify options.
 */
export const CONNECTOR_SCOPES = ["owned-meta:read", "owned-meta:write", "owned-meta:publish"] as const
export type ConnectorScope = typeof CONNECTOR_SCOPES[number]
export interface ConnectorCaller { subject: string; email: string }
/** One Auth0 client the connector accepts, with the name its calls are logged under (e.g. "claude", "chatgpt"). */
export interface ConnectorClient { name: string; id: string }
export interface ConnectorConfig {
  issuer: string; audience: string
  /** The first (or only) client; the publisher connector has only this one. */
  clientId: string
  /** Every client accepted, when the connector takes a list; absent means `clientId` alone. */
  clients?: ConnectorClient[]
  jwksUrl: string; callers: ConnectorCaller[]
}
export interface OAuthDeps {
  config: ConnectorConfig
  jwks(kid?: string): Promise<JsonWebKey[]>
  authorize(email: string): Promise<{ authorized: true; role: AdminRole; name?: string } | { authorized: false; reason: string }>
  sendCapable(email: string, role: AdminRole): Promise<boolean>
  nowSeconds(): number
  onRefuse?(reason: string): void
  /** The scopes this connector accepts. Defaults to the publisher's; the 434 connector passes its own (lib/connector-434). */
  scopes?: readonly string[]
}

const b64json = (part: string): Record<string, unknown> | null => { try { const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : null } catch { return null } }

export async function verifyConnectorToken(token: string | undefined, deps: OAuthDeps): Promise<AuthInfo | undefined> {
  const refuse = (reason: string) => { try { deps.onRefuse?.(reason) } catch { /* reporting never changes the decision */ } return undefined }
  const c = deps.config
  const m = token ? /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token) : null
  if (!m) return refuse("no_bearer_jwt")
  const header = b64json(m[1]), payload = b64json(m[2])
  if (!header || !payload) return refuse("malformed")
  if (header.alg !== "RS256" || typeof header.kid !== "string") return refuse("alg")
  let keys: JsonWebKey[]
  try { keys = await deps.jwks(header.kid) } catch { return refuse("jwks_unavailable") }
  const jwk = keys.find(k => k.kid === header.kid && k.kty === "RSA" && (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256"))
  if (!jwk) return refuse("kid")
  let valid = false
  try { valid = verifySignature("RSA-SHA256", Buffer.from(`${m[1]}.${m[2]}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(m[3], "base64url")) } catch { valid = false }
  if (!valid) return refuse("signature")
  const now = deps.nowSeconds()
  if (payload.iss !== c.issuer) return refuse("iss")
  const aud = payload.aud
  if (!(aud === c.audience || Array.isArray(aud) && aud.includes(c.audience))) return refuse("aud")
  if (typeof payload.exp !== "number" || payload.exp <= now) return refuse("exp")
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > now)) return refuse("nbf")
  if (typeof payload.iat !== "number" || typeof payload.sub !== "string" || !payload.sub) return refuse("claims")
  const accepted_clients: ConnectorClient[] = c.clients?.length ? c.clients : [{ name: "", id: c.clientId }]
  const client = accepted_clients.find(x => x.id === payload.azp)
  if (!client || payload.client_id !== undefined && payload.client_id !== client.id) return refuse("client")
  const accepted: readonly string[] = deps.scopes ?? CONNECTOR_SCOPES
  const scopes = [...new Set(typeof payload.scope === "string" ? payload.scope.split(" ").filter(s => accepted.includes(s)) : [])]
  if (!scopes.length) return refuse("scope")
  if (isSlackOnlySubject(payload.sub)) return refuse("slack_only_subject")
  const caller = c.callers.find(x => x.subject === payload.sub)
  if (!caller) return refuse("subject_not_mapped")
  const gate = await deps.authorize(caller.email)
  if (!gate.authorized || !await deps.sendCapable(caller.email, gate.role)) return refuse("admin_gate")
  return { token: token!, clientId: client.id, scopes, expiresAt: payload.exp, extra: { email: caller.email, role: gate.role, subject: payload.sub, ...(client.name ? { client: client.name } : {}), ...(gate.name ? { name: gate.name } : {}) } }
}

/** The most clients a connector's list may name. */
export const MAX_CONNECTOR_CLIENTS = 4
const CLIENT_ID_SHAPE = /^[A-Za-z0-9_-]{8,128}$/

/**
 * A client list, `name=id,name=id` (e.g. `claude=abc…,chatgpt=def…`); a single bare id is the one-client form, named
 * "claude" (the 434 connector's first client). Null when any entry is malformed, a name or id repeats, or there are more
 * than MAX_CONNECTOR_CLIENTS.
 */
export function parseClientList(raw: string | undefined): ConnectorClient[] | null {
  const parts = (raw ?? "").split(",").map(x => x.trim()).filter(Boolean)
  if (!parts.length || parts.length > MAX_CONNECTOR_CLIENTS) return null
  const out: ConnectorClient[] = []
  for (const p of parts) {
    const m = /^(?:([a-z][a-z0-9-]{1,31})=)?(.+)$/.exec(p)
    if (!m || !CLIENT_ID_SHAPE.test(m[2])) return null
    if (!m[1] && parts.length > 1) return null
    out.push({ name: m[1] ?? "claude", id: m[2] })
  }
  if (new Set(out.map(x => x.id)).size !== out.length || new Set(out.map(x => x.name)).size !== out.length) return null
  return out
}

/** The most people a connector's caller list may name, the founder included. */
export const MAX_CONNECTOR_CALLERS = 8

/** A Slack-only person's placeholder in a caller list, `slack-only:<name>`. It is not an Auth0 subject and never signs in. */
export const isSlackOnlySubject = (subject: string): boolean => /^slack-only:/i.test(subject)

/**
 * The one reader of a connector's caller list (`<prefix>_CALLERS`): the MCP sign-in below and Polí's Slack route
 * (lib/connector-434/dispatch.ts connectorCallerEmails) both use it, so a list one of them refuses, both refuse. A JSON
 * array of 1 to MAX_CONNECTOR_CALLERS entries, each exactly `{ subject, email }` with a 434media.com address; no subject
 * twice. Null when any entry is wrong: a list is taken whole or not at all.
 */
export function parseConnectorCallers(raw: string | undefined): ConnectorCaller[] | null {
  let list: unknown
  try { list = JSON.parse(raw || "null") } catch { return null }
  if (!Array.isArray(list) || !list.length || list.length > MAX_CONNECTOR_CALLERS) return null
  if (!list.every(x => x && typeof x.subject === "string" && x.subject.length > 3 && typeof x.email === "string" && /^[^\s@]+@434media\.com$/i.test(x.email) && Object.keys(x).length === 2)) return null
  if (new Set(list.map(x => x.subject)).size !== list.length) return null
  return list.map(x => ({ subject: x.subject, email: x.email.toLowerCase() }))
}

/**
 * Strict, fail-closed configuration. Returns null with problem names (never values) when incomplete. With `multiClient`
 * (the 434 connector), `<prefix>_CLIENT_ID` may be a client list (parseClientList); otherwise it is one id.
 */
export function loadConnectorConfig(env: Record<string, string | undefined>, prefix = "OWNED_META_CONNECTOR", opts: { multiClient?: boolean } = {}): { config: ConnectorConfig | null; problems: string[] } {
  const problems: string[] = []
  const https = (v: string | undefined) => { try { const u = new URL(v || ""); return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash } catch { return false } }
  const issuer = env[`${prefix}_ISSUER`], audience = env[`${prefix}_AUDIENCE`], clientId = env[`${prefix}_CLIENT_ID`], jwksUrl = env[`${prefix}_JWKS_URL`]
  if (!https(issuer) || !issuer!.endsWith("/")) problems.push(`${prefix}_ISSUER`)
  if (!https(audience)) problems.push(`${prefix}_AUDIENCE`)
  const clients = opts.multiClient ? parseClientList(clientId) : null
  if (opts.multiClient ? !clients : !clientId || !CLIENT_ID_SHAPE.test(clientId)) problems.push(`${prefix}_CLIENT_ID`)
  if (!https(jwksUrl) || issuer && https(issuer) && new URL(jwksUrl!).origin !== new URL(issuer).origin) problems.push(`${prefix}_JWKS_URL`)
  const callers = parseConnectorCallers(env[`${prefix}_CALLERS`])
  if (!callers) problems.push(`${prefix}_CALLERS`)
  return problems.length ? { config: null, problems } : { config: { issuer: issuer!, audience: audience!, clientId: clients ? clients[0].id : clientId!, ...(clients ? { clients } : {}), jwksUrl: jwksUrl!, callers: callers! }, problems }
}

/**
 * JWKS fetch with a 10-minute cache and a 5-second timeout. An unknown `kid` (key rotation) refetches once,
 * at most every 30 seconds — the pilot's jose cooldown — so a forged kid cannot hammer the issuer.
 */
export function remoteJwks(url: string, fetcher: typeof fetch = fetch, nowMs: () => number = Date.now) {
  let cached: { at: number; keys: JsonWebKey[] } | null = null
  const load = async () => {
    const response = await fetcher(new URL(url), { method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5_000) })
    const body = await response.json() as { keys?: JsonWebKey[] }
    if (!response.ok || !Array.isArray(body.keys)) throw new Error("jwks")
    cached = { at: nowMs(), keys: body.keys }
    return body.keys
  }
  return async (kid?: string): Promise<JsonWebKey[]> => {
    if (!cached || nowMs() - cached.at >= 600_000) return load()
    if (kid && !cached.keys.some(k => k.kid === kid) && nowMs() - cached.at >= 30_000) return load()
    return cached.keys
  }
}

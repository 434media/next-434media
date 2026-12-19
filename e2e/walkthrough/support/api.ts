import { request, type APIRequestContext, type APIResponse } from "@playwright/test"
import type { WalkthroughKey } from "../../../lib/staging/walkthrough-accounts"
import { blockedBy } from "./blocklist"
import { bypassSecret, previewOrigin, redact, sessionFile } from "./env"

/** Header names whose value is a credential: scrubbed from any text that names one. */
const CREDENTIAL_HEADER = /\b(cookie|set-cookie|authorization|x-vercel-protection-bypass)\b\s*[:=]\s*[^\s,;]+(\s*;\s*[^\s,;]+)*/gi

/**
 * The error to throw for a failed API request: its first line only, redacted. Playwright's own error ends with a call
 * log that lists every request header, the session cookie and the bypass header included (playwright-core 1.66.1,
 * APIRequestContext._sendRequest), and the list reporter prints the whole error to the public job log. GitHub masks the
 * bypass secret there but not a cookie. The original error is dropped, not chained, so its call log goes nowhere.
 */
export function safeRequestError(err: unknown): Error {
  const first = (err instanceof Error ? err.message : String(err)).split("\n")[0]
  return new Error(redact(first.replace(CREDENTIAL_HEADER, "$1: [redacted]")))
}

/** ctx.fetch, with a failure rethrown as safeRequestError. Every walkthrough API request goes through this. */
export async function sendSafely(ctx: APIRequestContext, url: string, options: Parameters<APIRequestContext["fetch"]>[1]): Promise<APIResponse> {
  try {
    return await ctx.fetch(url, options)
  } catch (err) {
    throw safeRequestError(err)
  }
}

export interface ApiAnswer {
  status: number
  body: unknown
}

/**
 * Calls the preview's admin API with one account's saved session, the way the account's own browser would (TSK-86).
 * It refuses, before sending, any path outside /api/ and anything the block list names, so a journey cannot send,
 * publish or spend even by mistake. The bypass header goes only to the preview's origin, the context's base URL.
 */
export class RoleApi {
  private constructor(
    readonly key: WalkthroughKey,
    private readonly ctx: APIRequestContext,
  ) {}

  static async open(key: WalkthroughKey): Promise<RoleApi> {
    const bypass = bypassSecret()
    const ctx = await request.newContext({
      baseURL: previewOrigin(),
      storageState: sessionFile(key),
      extraHTTPHeaders: bypass ? { "x-vercel-protection-bypass": bypass } : {},
    })
    return new RoleApi(key, ctx)
  }

  /** An API context with no session: what someone who is not signed in gets. */
  static async signedOut(): Promise<APIRequestContext> {
    const bypass = bypassSecret()
    return request.newContext({ baseURL: previewOrigin(), extraHTTPHeaders: bypass ? { "x-vercel-protection-bypass": bypass } : {} })
  }

  async call(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, data?: unknown): Promise<ApiAnswer> {
    if (!path.startsWith("/api/")) throw new Error(`the walkthrough calls only /api/ paths, not ${path}`)
    const pathname = path.split("?")[0]
    const rule = blockedBy(method, pathname)
    if (rule) throw new Error(`the walkthrough refused ${method} ${pathname}: ${rule.why}`)
    const res = await sendSafely(this.ctx, path, { method, data, failOnStatusCode: false, maxRedirects: 0 })
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    return { status: res.status(), body }
  }

  async close(): Promise<void> {
    await this.ctx.dispose()
  }
}

/**
 * A minimal Slack Web API client, ported from cos-crm-pilot `lib/slack/api.ts` (Polí slice 4): the bot token in a
 * header, never logged or returned. Only what the rules-only front end needs: post a reply and read a thread. The
 * pilot's file upload (MilCityUSA images) is not ported (decision D4). Injected fetcher for tests.
 */
export interface SlackMessage { user?: string; bot_id?: string; text?: string; ts?: string; thread_ts?: string; subtype?: string }

export interface SlackApi {
  /** A reply in a conversation, in a thread when `threadTs` is given. */
  post(channel: string, text: string, threadTs?: string): Promise<boolean>
  /** A thread's messages (conversations.replies), oldest first; [] when Slack refuses. */
  threadHistory(channel: string, threadTs: string): Promise<SlackMessage[]>
}

export function slackApi(botToken: string, fetcher: typeof fetch = fetch): SlackApi {
  const call = async (method: string, init: { get?: Record<string, string>; post?: Record<string, unknown> }) => {
    const url = new URL(`https://slack.com/api/${method}`)
    if (init.get) url.search = new URLSearchParams(init.get).toString()
    const response = await fetcher(url, {
      method: init.post ? "POST" : "GET",
      headers: { authorization: `Bearer ${botToken}`, ...(init.post ? { "content-type": "application/json; charset=utf-8" } : {}) },
      ...(init.post ? { body: JSON.stringify(init.post) } : {}),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    })
    return (await response.json().catch(() => ({ ok: false }))) as { ok?: boolean; error?: string; messages?: SlackMessage[] }
  }
  return {
    async post(channel, text, threadTs) {
      return (await call("chat.postMessage", { post: { channel, text, unfurl_links: false, unfurl_media: false, ...(threadTs ? { thread_ts: threadTs } : {}) } })).ok === true
    },
    async threadHistory(channel, threadTs) {
      const r = await call("conversations.replies", { get: { channel, ts: threadTs, limit: "100", inclusive: "true" } })
      return r.ok && Array.isArray(r.messages) ? r.messages : []
    },
  }
}

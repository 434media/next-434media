/**
 * Where Polí's Slack route may run, and the switch it reads (Polí slice 4; founder, 2026-12-05, "approved, 12-21").
 *
 *  - Production: always, against production, under the stored kill switch (lib/agent/controls.ts readAgentControls).
 *  - A Vercel preview: only when the whole deployment is on the staging store (lib/preview-auth.ts checkAuthProject,
 *    c434-staging, made-up data), and then under the staging store's own switch, read the way Polí slice 1 reads it
 *    (lib/agent/poli-server.ts readPoliMode). Capture mode (`CONNECTOR_434_SLACK_CAPTURE=1`) is honoured only here.
 *  - Anything else, development included, and a preview not on staging: refused before the body is read.
 *
 * Settings: `CONNECTOR_434_SLACK_SIGNING_SECRET`, `CONNECTOR_434_SLACK_TEAM_ID`, `CONNECTOR_434_SLACK_BOT_TOKEN` and
 * `CONNECTOR_434_SLACK_MEMBERS` (lib/slack/members.ts). Missing any of the first three refuses the request.
 *
 * Pure apart from the injected store read.
 */
import { parseControls, readAgentControls, STOPPED, type AgentControls } from "../agent/controls"
import { checkAuthProject, deployEnv, STAGING_PROJECT_ID } from "../preview-auth"

type Env = Record<string, string | undefined>

export const SLACK_ENV = {
  signingSecret: "CONNECTOR_434_SLACK_SIGNING_SECRET",
  teamId: "CONNECTOR_434_SLACK_TEAM_ID",
  botToken: "CONNECTOR_434_SLACK_BOT_TOKEN",
  capture: "CONNECTOR_434_SLACK_CAPTURE",
} as const

export type SlackFence =
  | { ok: true; env: "production" | "preview"; capture: boolean; signingSecret: string; teamId: string; botToken: string }
  | { ok: false; reason: string }

export function slackFence(env: Env = process.env): SlackFence {
  const de = deployEnv(env)
  if (de === "development") return { ok: false, reason: "development" }
  if (de === "preview") {
    const check = checkAuthProject(env)
    if (!check.ok || check.projectId !== STAGING_PROJECT_ID) return { ok: false, reason: "preview-not-on-staging" }
  } else if (!checkAuthProject(env).ok) {
    return { ok: false, reason: "production-on-staging" }
  }
  const signingSecret = env[SLACK_ENV.signingSecret] ?? "", teamId = env[SLACK_ENV.teamId] ?? "", botToken = env[SLACK_ENV.botToken] ?? ""
  // Capture needs no bot token: nothing is posted.
  const capture = de === "preview" && env[SLACK_ENV.capture] === "1"
  if (!signingSecret || !teamId || (!botToken && !capture)) return { ok: false, reason: "not-configured" }
  return { ok: true, env: de, capture, signingSecret, teamId, botToken }
}

/** The switch for this deployment: production's stored switch, or on a staging preview the staging store's; else stopped. */
export async function readSlackControls(env: Env = process.env, readStored?: () => Promise<unknown>): Promise<AgentControls> {
  const de = deployEnv(env)
  if (de === "production") return readAgentControls(readStored, env)
  const check = checkAuthProject(env)
  if (de !== "preview" || !check.ok || check.projectId !== STAGING_PROJECT_ID) return { ...STOPPED }
  try {
    const read =
      readStored ??
      (async () => {
        const [{ getDb }, { AGENT_CONTROLS_DOC }] = await Promise.all([import("../firebase-admin"), import("../agent/controls")])
        return (await getDb().collection(AGENT_CONTROLS_DOC.collection).doc(AGENT_CONTROLS_DOC.id).get()).data()
      })
    return parseControls(await read())
  } catch {
    return { ...STOPPED }
  }
}

/**
 * Polí's Slack commands (Polí slice 4; founder, 2026-12-05, decision D1: rules-only, no model call). Fixed words, read
 * by code: `tasks`, `new <title> due YYYY-MM-DD`, `note TSK-n <text>` (a result when the text starts `result:`),
 * `done TSK-n <note>`, `help`. Anything else is `unknown`, answered with the one-line help.
 *
 * Pure.
 */
export type SlackCommand =
  | { cmd: "tasks" }
  | { cmd: "help" }
  | { cmd: "new"; title: string; due?: string }
  | { cmd: "note"; ref: string; text: string; kind: "progress" | "result" }
  | { cmd: "done"; ref: string; note: string }
  | { cmd: "unknown" }

export const HELP =
  "In Slack I run five commands: `tasks` (your open tasks, in a DM), `new <title> due YYYY-MM-DD`, `note TSK-12 <text>`, " +
  "`done TSK-12 <note>` and `help`. For anything else, ask your own Claude or ChatGPT on the 434 connector."

/** The answer to a `new` that carries no date: every task has one (lib/task-rule.ts), and none is made up for it. */
export const NEW_NEEDS_DATE = "The due date is missing, so I did not create it. Every task has one. Send it again with the day it is due: `new <title> due YYYY-MM-DD`."

/** The message's words, without @mentions and Slack's link wrapping, on one line. */
export function commandText(text: string): string {
  return text.replace(/<@[UW][A-Z0-9]+(?:\|[^<>]*)?>/g, " ").replace(/\s+/g, " ").trim()
}

export function parseCommand(text: string): SlackCommand {
  const t = commandText(text)
  if (/^(tasks|my tasks|list)[.!?]?$/i.test(t)) return { cmd: "tasks" }
  if (/^help[.!?]?$/i.test(t)) return { cmd: "help" }
  let m = /^new\s+(.+?)(?:\s+due\s+(\d{4}-\d{2}-\d{2}))?$/i.exec(t)
  if (m) return { cmd: "new", title: m[1].trim(), ...(m[2] ? { due: m[2] } : {}) }
  m = /^note\s+(TSK-\d{1,7})\s+(.+)$/i.exec(t)
  if (m) {
    const result = /^result:\s*/i.exec(m[2])
    return { cmd: "note", ref: m[1].toUpperCase(), text: result ? m[2].slice(result[0].length) : m[2], kind: result ? "result" : "progress" }
  }
  m = /^done\s+(TSK-\d{1,7})\s+(.+)$/i.exec(t)
  if (m) return { cmd: "done", ref: m[1].toUpperCase(), note: m[2] }
  return { cmd: "unknown" }
}

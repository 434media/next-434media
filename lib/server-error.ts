/**
 * The server's own reason for a refused admin request, in plain words for a toast or an inline error.
 *
 * Admin routes answer a refusal with `{ error: "Forbidden: you can delete only your own tasks" }` (the role matrix,
 * security log ADM-5). A screen that throws its own "Failed to delete task" hides that reason, so a crm_only person sees
 * nothing useful. These helpers keep the server's words, minus the status prefix.
 */

/** "Forbidden: you can delete only your own tasks" → "You can delete only your own tasks." */
export function plainServerError(error: unknown, fallback: string): string {
  if (typeof error !== "string" || !error.trim()) return fallback
  let text = error.trim().replace(/^(forbidden|unauthorized|error)\s*:\s*/i, "")
  if (/^full admin access required\.?$/i.test(text)) return "Only a full admin can do this."
  if (/^unauthorized\.?$/i.test(error.trim())) return "Your session has ended. Sign in again."
  if (/^admin access required\.?$/i.test(text)) return "You don't have access to this."
  if (!text) return fallback
  text = text[0].toUpperCase() + text.slice(1)
  return /[.!?]$/.test(text) ? text : `${text}.`
}

/** The plain reason from a failed fetch Response, or the fallback when the body has none. */
export async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.clone().json()
    return plainServerError(body?.error, fallback)
  } catch {
    return fallback
  }
}

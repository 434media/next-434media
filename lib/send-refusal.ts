/**
 * Whether a failed send is known not to have gone out.
 *
 * SendRefused: the mail service answered and did not take the email, so it may be tried again. Any other failure (no
 * answer, a server error, a repeat of a key it has already seen) leaves it unknown, and an email that may have gone out
 * is never sent again without a person saying so. Pure, so the tests and every send path read one rule.
 */
export class SendRefused extends Error {}

/** Resend's `error`, as something to throw: SendRefused only for a clear refusal. */
export function sendError(error: { message?: string; statusCode?: number | null }): Error {
  const message = error.message || "The mail service gave no reason"
  const code = error.statusCode ?? 0
  // 408: it gave up waiting. 409: the key was used before, so an earlier request may have been taken.
  return code >= 400 && code < 500 && code !== 408 && code !== 409 ? new SendRefused(message) : new Error(message)
}

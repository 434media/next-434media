import type { Page } from "@playwright/test"
import { redact, type Credentials } from "./env"

/** The admin shell's message for an account that signs in but is not on the roster (components/admin/AdminPortalLayout.tsx). */
export const NOT_AUTHORIZED = "This account is not authorized for the 434 Media admin"

export type SignInResult = { ok: true } | { ok: false; message: string }

/** Null when the page is on the preview's own origin; otherwise what to report instead of typing a credential. */
export function offOrigin(pageUrl: string, origin: string): string | null {
  let at: string
  try {
    at = new URL(pageUrl).origin
  } catch {
    at = "an unreadable address"
  }
  return at === origin ? null : `the sign-in page was on ${at}, not the preview; nothing was typed`
}

/**
 * Signs in through the admin's own email form, as a person would: "Sign in with Email", the address and password,
 * "Sign In". Resolves once the shell shows its sidebar, or with the message the form showed instead. An error never
 * carries a credential (redact). The browser may follow a redirect to another origin (browser.ts guards only the
 * preview's own requests), so it types the address and the password only while the page is on the preview's origin.
 */
export async function signIn(page: Page, origin: string, who: Credentials): Promise<SignInResult> {
  try {
    await page.goto(`${origin}/admin/todo`, { waitUntil: "domcontentloaded" })
    const away = offOrigin(page.url(), origin)
    if (away) return { ok: false, message: away }
    await page.getByRole("button", { name: "Sign in with Email" }).click()
    for (const [field, value] of [["#email", who.email], ["#password", who.password]] as const) {
      const moved = offOrigin(page.url(), origin)
      if (moved) return { ok: false, message: moved }
      await page.locator(field).fill(value)
    }
    await page.getByRole("button", { name: "Sign In", exact: true }).click()
    const shell = page.locator("aside nav").first()
    const refusal = page.getByText(NOT_AUTHORIZED)
    // The shell's error box: a red panel above the form holding one line of text.
    const errorBox = page.locator("p.text-red-200").first()
    await Promise.race([
      shell.waitFor({ state: "visible", timeout: 30_000 }),
      refusal.waitFor({ state: "visible", timeout: 30_000 }),
      errorBox.waitFor({ state: "visible", timeout: 30_000 }),
    ])
    if (await shell.isVisible()) return { ok: true }
    if (await refusal.isVisible()) return { ok: false, message: NOT_AUTHORIZED }
    return { ok: false, message: redact((await errorBox.textContent())?.trim() || "the sign-in form showed an error") }
  } catch (err) {
    return { ok: false, message: redact(err instanceof Error ? err.message.split("\n")[0] : String(err)) }
  }
}

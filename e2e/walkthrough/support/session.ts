import type { Page } from "@playwright/test"
import { redact, type Credentials } from "./env"

/** The admin shell's message for an account that signs in but is not on the roster (components/admin/AdminPortalLayout.tsx). */
export const NOT_AUTHORIZED = "This account is not authorized for the 434 Media admin"

export type SignInResult = { ok: true } | { ok: false; message: string }

/**
 * Signs in through the admin's own email form, as a person would: "Sign in with Email", the address and password,
 * "Sign In". Resolves once the shell shows its sidebar, or with the message the form showed instead. An error never
 * carries a credential (redact).
 */
export async function signIn(page: Page, origin: string, who: Credentials): Promise<SignInResult> {
  try {
    await page.goto(`${origin}/admin/todo`, { waitUntil: "domcontentloaded" })
    await page.getByRole("button", { name: "Sign in with Email" }).click()
    await page.locator("#email").fill(who.email)
    await page.locator("#password").fill(who.password)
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

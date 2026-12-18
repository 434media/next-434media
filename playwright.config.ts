import { defineConfig, devices } from "@playwright/test"

/**
 * The staging walkthrough (TSK-86): every admin area, walked as each roster role on a Vercel preview, from
 * .github/workflows/staging-walkthrough.yml. It reports; it does not block a merge.
 *
 * Nothing is recorded that could hold a session or an address: no traces, videos, screenshots or HTML report. The
 * results go to the runner's temporary folder (e2e/walkthrough/support/env.ts), and the reporter in
 * e2e/walkthrough/summary.ts writes the role × area table to the job summary. Browsers are installed on the runner
 * only, never on a workstation.
 */
export default defineConfig({
  testDir: "e2e/walkthrough",
  testMatch: "**/*.spec.ts",
  globalSetup: "./e2e/walkthrough/global-setup.ts",
  forbidOnly: true,
  workers: 2,
  retries: 1,
  timeout: 180_000,
  reporter: [["list"], ["./e2e/walkthrough/summary.ts"]],
  outputDir: "e2e-output",
  use: {
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
    trace: "off",
    video: "off",
    screenshot: "off",
  },
})

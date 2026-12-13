import type React from "react"
import { Anton, Atkinson_Hyperlegible } from "next/font/google"
import styles from "./hkgk.module.css"
import { PageCounts } from "./_components/PageCounts"

// The two pages' own type, approved in the V2 design review (2026-12-12):
// Anton for display, Atkinson Hyperlegible for reading, because the readers are
// students as young as elementary school. next/font self-hosts both, so the
// pages make no request to Google from the visitor's browser.
const display = Anton({ weight: "400", subsets: ["latin"], variable: "--hkgk-display", display: "swap" })
const text = Atkinson_Hyperlegible({
  weight: ["400", "700"],
  subsets: ["latin"],
  variable: "--hkgk-text",
  display: "swap",
})

// Page counts: Vercel Web Analytics on these pages only, no third-party tracker
// (founder, 2026-12-13). See _components/PageCounts.tsx.
export default function HkgkLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className={`${display.variable} ${text.variable} ${styles.page}`}>
      {children}
      <PageCounts />
    </div>
  )
}

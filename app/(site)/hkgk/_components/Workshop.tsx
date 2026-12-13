import type { ReactNode } from "react"
import styles from "../hkgk.module.css"
import { Arrow, FIVE_COLOURS } from "./art"

const EMAIL = "build@434media.com"

/**
 * The workshop invitation at the foot of each page, directly above the 434
 * footer (V3, founder-approved 2026-12-12). A plain mailto link: no form, so
 * nothing is collected on a page children read. Clicks on it are counted, by
 * name only, as "Workshop email" (data-count; see PageCounts.tsx).
 */
export function Workshop({
  tone,
  label,
  title,
  body,
}: {
  /** "sun": the Believe orange. "paper": the Five Things cream under the five-colour strip. */
  tone: "sun" | "paper"
  label: string
  title: ReactNode
  body: string
}) {
  return (
    <>
      {tone === "paper" && (
        <div className={styles.strip} aria-hidden="true">
          {FIVE_COLOURS.map((c) => (
            <span key={c} style={{ background: c }} />
          ))}
        </div>
      )}
      <section
        aria-labelledby="hkgk-workshop"
        className={`${styles.workshop} ${tone === "sun" ? styles.workshopSun : styles.workshopPaper}`}
      >
        <p className={styles.workshopLabel}>{label}</p>
        <h2 id="hkgk-workshop" className={`${styles.display} ${styles.workshopTitle}`}>
          {title}
        </h2>
        <p className={styles.workshopBody}>{body}</p>
        <a href={`mailto:${EMAIL}`} className={styles.workshopEmail} data-count="Workshop email">
          {EMAIL}
          <Arrow />
        </a>
      </section>
    </>
  )
}

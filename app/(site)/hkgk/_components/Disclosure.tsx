"use client"

import { useId, useState, type ReactNode } from "react"
import styles from "../hkgk.module.css"

/**
 * One item that opens and closes on a tap: a heading whose button carries the
 * state, and the panel it controls. Several can be open at once. Motion is CSS
 * (hkgk.module.css), and reduced motion turns it off.
 */
export function Disclosure({
  header,
  children,
  defaultOpen = false,
  className,
}: {
  header: ReactNode
  children: ReactNode
  defaultOpen?: boolean
  className?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()

  return (
    <article className={className}>
      <h2 className={styles.heading}>
        <button
          type="button"
          className={styles.trigger}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((o) => !o)}
        >
          {header}
          <svg
            className={styles.plus}
            aria-hidden="true"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
          >
            <path d="M5 12h14" />
            <path className={styles.plusBar} d="M12 5v14" />
          </svg>
        </button>
      </h2>
      <div id={panelId} className={open ? `${styles.panel} ${styles.panelOpen}` : styles.panel}>
        <div className={styles.panelInner}>{children}</div>
      </div>
    </article>
  )
}

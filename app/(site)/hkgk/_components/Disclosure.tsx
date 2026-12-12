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
  open: controlledOpen,
  onToggle,
}: {
  header: ReactNode
  children: ReactNode
  defaultOpen?: boolean
  className?: string
  /** Set by DisclosureGroup, which holds the state for its items. */
  open?: boolean
  onToggle?: () => void
}) {
  const [ownOpen, setOwnOpen] = useState(defaultOpen)
  const open = controlledOpen ?? ownOpen
  const toggle = onToggle ?? (() => setOwnOpen((o) => !o))
  const panelId = useId()

  return (
    <article className={className}>
      <h2 className={styles.heading}>
        <button
          type="button"
          className={styles.trigger}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={toggle}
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

export type GroupItem = { id: string; className: string; header: ReactNode; body: ReactNode }

/**
 * Items that start closed and open one at a time: opening one closes the one
 * that was open. "expand all" opens every item; while more than one is open,
 * a tap opens or closes just that item (founder, 2026-12-12).
 */
export function DisclosureGroup({ items, label }: { items: GroupItem[]; label: string }) {
  const [openIds, setOpenIds] = useState<string[]>([])

  function toggle(id: string) {
    setOpenIds((cur) => {
      if (cur.includes(id)) return cur.filter((x) => x !== id)
      return cur.length <= 1 ? [id] : [...cur, id]
    })
  }

  return (
    <>
      <p className={styles.tapLine}>
        Tap to open or{" "}
        <button type="button" className={styles.expandAll} onClick={() => setOpenIds(items.map((i) => i.id))}>
          expand all
        </button>
        .
      </p>
      <section aria-label={label}>
        {items.map((item) => (
          <Disclosure
            key={item.id}
            className={item.className}
            header={item.header}
            open={openIds.includes(item.id)}
            onToggle={() => toggle(item.id)}
          >
            {item.body}
          </Disclosure>
        ))}
      </section>
    </>
  )
}

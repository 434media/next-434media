import type { Metadata } from "next"
import Link from "next/link"
// Believe: the keynote's three beliefs and a bonus tip, for the students who
// heard it. Copy is the founder's, verbatim from "HKGK Pages_Copy Review"
// (2026-12-12); design is the V2 review he approved the same day.
//
// Indexed and listed in app/sitemap.ts. No third-party trackers: the readers
// include children, so /hkgk is in lib/tracking-scope.ts with /admin and the
// other untracked routes. Visits are counted by Vercel Web Analytics alone
// (../_components/PageCounts.tsx).
import styles from "../hkgk.module.css"
import { Disclosure } from "../_components/Disclosure"
import { Arrow, FIVE_COLOURS, Sunrise } from "../_components/art"
import { Workshop } from "../_components/Workshop"

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://www.434media.com"

const title = "Believe | HKGK"
const description =
  "Three beliefs and a bonus tip for navigating life, developing judgment and believing in yourself."

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/hkgk/believe" },
  openGraph: {
    title,
    description,
    url: `${siteUrl}/hkgk/believe`,
    siteName: "434 MEDIA",
    // The card is this segment's opengraph-image.tsx, wired in by Next.
    locale: "en_US",
    type: "article",
  },
  twitter: {
    card: "summary_large_image",
    title,
    description,
  },
}

const JUDGMENT = [
  "people",
  "environments",
  "consequences",
  "opportunity",
  "when to leave",
  "when to stay",
  "when something doesn’t feel right",
]

function BeliefHeader({ label, title }: { label: string; title: string }) {
  return (
    <span className={styles.triggerText}>
      <span className={styles.label}>{label}</span>
      <span className={`${styles.display} ${styles.beliefTitle}`}>{title}</span>
    </span>
  )
}

export default function BelievePage() {
  return (
    <div className={styles.column}>
      <header className={styles.sunHeader}>
        <h1 className={`${styles.display} ${styles.believeTitle}`}>Believe.</h1>
        <p className={styles.lede}>Three things to believe when life doesn’t go your way.</p>
        <Sunrise className={styles.sun} />
      </header>

      <section aria-label="The beliefs">
        <Disclosure
          className={styles.belief}
          header={<BeliefHeader label="01 · Perspective + Certainty" title="The sun will come out tomorrow." />}
        >
          <div className={styles.beliefBody}>
            <p className={styles.focal}>What matters enormously today may not matter nearly as much tomorrow.</p>
            <p className={styles.support}>
              The embarrassment, rejection, grade, argument, team, friend group, clothes or opinion of somebody in
              the hallway—it may feel permanent, but that doesn’t mean it is.
            </p>
          </div>
        </Disclosure>

        <Disclosure
          className={styles.belief}
          header={<BeliefHeader label="02 · Agency + Judgment" title="I have a choice. Make a good one." />}
        >
          <div className={styles.beliefBody}>
            <p>A bad decision and bad judgment are not always the same thing.</p>
            <div className={styles.example}>
              <span className={`${styles.label} ${styles.exampleLabel}`}>Example</span>
              <p className={styles.exampleRow}>
                Playing a video game past bedtime <strong>= probably a bad decision.</strong>
              </p>
              <p className={styles.exampleRow}>
                Doing something cruel, dangerous, dishonest, or inappropriate while playing{" "}
                <strong className={styles.judgment}>= judgment problem.</strong>
              </p>
            </div>
            <p className={styles.focal}>
              You’re going to make bad decisions. The goal is to learn from them and develop better judgment.
            </p>
            <p className={styles.support}>This means developing judgment about:</p>
            <ul className={styles.judgmentList}>
              {JUDGMENT.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        </Disclosure>

        <Disclosure
          className={styles.belief}
          header={
            <BeliefHeader label="03 · Structure + Resilience" title="Systems work. Find one that works for you." />
          }
        >
          <div className={styles.beliefBody}>
            <p className={styles.focal}>You won’t always feel motivated. That’s why systems matter.</p>
            <p className={`${styles.display} ${styles.systems}`}>
              Faith. Family. Routine. Coaches. Teachers. Principles. Habits.
            </p>
            <p>Find a system you can rely on, especially when things aren’t going your way.</p>
            <p className={styles.support}>
              The official Hood Kid, Good Kid (HKGK) system is The Foundational Five, also known as the 5 Things.
            </p>
            <Link href="/hkgk/5-things" className={styles.cta}>
              <span className={styles.strip} aria-hidden="true">
                {FIVE_COLOURS.map((c) => (
                  <span key={c} style={{ background: c }} />
                ))}
              </span>
              <span className={styles.ctaText}>
                Explore the 5 Things
                <Arrow />
              </span>
            </Link>
          </div>
        </Disclosure>

        <Disclosure
          className={styles.bonus}
          header={<BeliefHeader label="Bonus tip" title="Tell yourself the truth." />}
        >
          <div className={styles.beliefBody}>
            <p className={styles.support}>
              Sometimes we change ourselves because we want a group to accept us. Eventually I had to learn that
              fitting into the room wasn’t nearly as important as knowing who I was when I walked into it.
            </p>
            <p className={styles.focal}>Believe you are worthy of the moment.</p>
            <p className={`${styles.display} ${styles.closer}`}>You can only be you. And you is good enough.</p>
          </div>
        </Disclosure>
      </section>

      <footer className={styles.credits}>
        <span>Executive Producer: 434 MEDIA</span>
        <span>Creator: Marcos Resendez</span>
      </footer>

      <Workshop
        tone="sun"
        label="Believe."
        title={
          <>
            Bring <em>BELIEF</em> to your city.
          </>
        }
        body="Explore workshops for schools, organizations and communities."
      />
    </div>
  )
}

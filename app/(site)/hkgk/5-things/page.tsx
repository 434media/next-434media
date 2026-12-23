import type { Metadata } from "next"
import type { ReactNode } from "react"
import Link from "next/link"
// Five Things, also known as The Foundational Five: five habits to practise
// every day. Copy is the founder's, verbatim from "HKGK Pages_Copy Review"
// (2026-12-12), with the headline he changed in the V2 design review to
// FIVE THINGS over "aka The Foundational Five".
//
// Indexed and listed in app/sitemap.ts. No third-party trackers: the readers
// include children, so /hkgk is in lib/tracking-scope.ts. Visits are counted by
// Vercel Web Analytics alone (../_components/PageCounts.tsx).
import styles from "../hkgk.module.css"
import { DisclosureGroup } from "../_components/Disclosure"
import { Workshop } from "../_components/Workshop"
import {
  Arrow,
  DietIcon,
  FinancialIcon,
  FitnessIcon,
  Handprint,
  MentalIcon,
  PhysicalIcon,
  RestIcon,
  WaterIcon,
  WordsIcon,
} from "../_components/art"

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://www.434media.com"

const title = "The Foundational Five | HKGK"
const description =
  "Five things to practice every day, at every age: water, rest, a balanced diet, words and manners, and fitness."

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/hkgk/5-things" },
  openGraph: {
    title,
    description,
    url: `${siteUrl}/hkgk/5-things`,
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

// The bands' own colours, from the palette on the page root (hkgk.module.css).
const PAPER = "var(--hkgk-paper)"
const INK = "var(--hkgk-ink)"

function BandHeader({ icon, name }: { icon: ReactNode; name: string }) {
  return (
    <>
      <span className={styles.bandIcon}>{icon}</span>
      <span className={`${styles.display} ${styles.bandName}`}>{name}</span>
    </>
  )
}

export default function FiveThingsPage() {
  return (
    <div className={styles.column}>
      <header className={styles.fiveHeader}>
        <div className={styles.lockup}>
          <h1 className={`${styles.display} ${styles.fiveTitle}`}>
            <span className={styles.five}>Five</span> <span className={styles.things}>Things</span>
          </h1>
          <div className={styles.hand}>
            <Handprint />
          </div>
        </div>
        <p className={styles.aka}>aka The Foundational Five</p>
        <p>Five things to practice every day, at every age.</p>
        <p className={styles.lede}>It’s not about perfection. It’s about progression.</p>
      </header>

      <DisclosureGroup
        label="The five things"
        items={[
          {
            id: "water",
            className: `${styles.band} ${styles.water}`,
            header: <BandHeader icon={<WaterIcon fg={PAPER} bg="var(--hkgk-water)" />} name="Water" />,
            body: (
              <ul className={styles.bandBody}>
                <li>Drink water throughout the day.</li>
                <li>Don’t wait until you’re thirsty to think about hydration.</li>
                <li>
                  <strong>Start:</strong> make water your first drink of the day.
                </li>
              </ul>
            ),
          },
          {
            id: "rest",
            className: `${styles.band} ${styles.rest}`,
            header: <BandHeader icon={<RestIcon fg={PAPER} bg="var(--hkgk-rest)" />} name="Rest" />,
            body: (
              <ul className={styles.bandBody}>
                <li>Rest is part of the work.</li>
                <li>
                  Everything is harder when you’re tired: learning, playing, practicing patience and using your words
                  and manners.
                </li>
                <li>
                  <strong>Start:</strong> establish a bedtime routine and stick to it.
                </li>
              </ul>
            ),
          },
          {
            id: "diet",
            className: `${styles.band} ${styles.diet}`,
            header: <BandHeader icon={<DietIcon fg={PAPER} bg="var(--hkgk-diet)" />} name="Balanced Diet" />,
            body: (
              <ul className={styles.bandBody}>
                <li>Eat a variety of foods: protein foods, vegetables, fruits, grains and dairy or suitable alternatives.</li>
                <li>Learn what your body needs, not just what it wants.</li>
                <li>
                  <strong>Challenge:</strong> how many food groups can you identify on your plate?
                </li>
              </ul>
            ),
          },
          {
            id: "words",
            className: `${styles.band} ${styles.bandDark} ${styles.words}`,
            header: <BandHeader icon={<WordsIcon fg={INK} bg="var(--hkgk-words)" />} name="Words & Manners" />,
            body: (
              <ul className={styles.bandBody}>
                <li>
                  Say please, thank you and I’m sorry.{" "}
                  <span className={styles.aside}>(Bonus: the best apology is changed behavior.)</span>
                </li>
                <li>
                  Emotional outbursts are not a substitute for communication. They’re a precursor to a conversation.
                </li>
                <li>
                  Greet people by name, give them your attention and remember: it’s OK to be shy and confident at the
                  same time. Your voice doesn’t have to be loud to carry power.
                </li>
              </ul>
            ),
          },
          {
            id: "fitness",
            className: `${styles.band} ${styles.bandDark} ${styles.fitness}`,
            header: <BandHeader icon={<FitnessIcon fg={INK} />} name="Fitness" />,
            body: (
              <div className={styles.bandBody}>
                <p>Fitness isn’t just physical.</p>
                <div className={styles.kind}>
                  <PhysicalIcon fg={INK} />
                  <p>
                    <strong>Physical:</strong> Move your body. Run, jump, play.
                  </p>
                </div>
                <div className={styles.kind}>
                  <MentalIcon fg={INK} />
                  <p>
                    <strong>Mental:</strong> Use your words, lean on your faith and keep learning.
                  </p>
                </div>
                <div className={styles.kind}>
                  <FinancialIcon fg={INK} bg="var(--hkgk-fitness)" />
                  <p>
                    <strong>Financial:</strong> All things money, honey! Learn. Earn. Return.
                  </p>
                </div>
              </div>
            ),
          },
        ]}
      />

      <section className={styles.closing}>
        <p className={`${styles.display} ${styles.closingLine}`}>You can’t give what you don’t have.</p>
        <p className={styles.closingSupport}>Take care of yourself so you can contribute to others.</p>
        <Link href="/hkgk/believe" className={styles.backLink}>
          Believe in a system that works for you.
          <Arrow />
        </Link>
      </section>

      <footer className={styles.credits}>
        <span>Executive Producer: 434 MEDIA</span>
        <span>Creator: Marcos Resendez</span>
      </footer>

      <Workshop
        tone="paper"
        label="The Foundational Five"
        title="Put the 5 Things into practice."
        body="Bring The Foundational Five to your family, school or organization."
      />
    </div>
  )
}

import type { ReactNode } from "react"
import { HAND_CREASES, HAND_PATHS, HAND_RED, HAND_VIEWBOX, PAPER, SUN_DISC, SUN_RAYS, SUN_VIEWBOX } from "./shapes"

// Decorative drawings for the two pages. Every one is aria-hidden: the words
// beside it carry the meaning.

/** The half sun rising under the Believe headline. */
export function Sunrise({ className }: { className?: string }) {
  return (
    <svg className={className} aria-hidden="true" focusable="false" viewBox={SUN_VIEWBOX}>
      <g stroke={PAPER} strokeWidth="10" strokeLinecap="round">
        {SUN_RAYS.map((d) => (
          <path key={d} d={d} />
        ))}
      </g>
      <path d={SUN_DISC} fill={PAPER} />
    </svg>
  )
}

/** The handprint, the mark of the Five Things. */
export function Handprint() {
  return (
    <svg aria-hidden="true" focusable="false" viewBox={HAND_VIEWBOX}>
      <defs>
        <filter id="hkgk-hand-edge" x="-4%" y="-4%" width="108%" height="108%">
          <feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves={2} seed={4} />
          <feDisplacementMap in="SourceGraphic" scale={6} xChannelSelector="R" yChannelSelector="G" />
        </filter>
        <mask id="hkgk-hand-creases" maskUnits="userSpaceOnUse" x="-6" y="0" width="496" height="556">
          <rect x="-6" width="496" height="556" fill="#fff" />
          <path d={HAND_CREASES} stroke="#000" strokeWidth="7" strokeLinecap="round" fill="none" />
        </mask>
      </defs>
      <g filter="url(#hkgk-hand-edge)">
        <g mask="url(#hkgk-hand-creases)" fill={HAND_RED}>
          {HAND_PATHS.map((d, i) => (
            <path key={i} d={d} />
          ))}
        </g>
      </g>
    </svg>
  )
}

export { FIVE_COLOURS } from "./shapes"

type IconProps = { fg: string; bg?: string; size?: number }

function Icon({ size = 48, children }: { size?: number; children: ReactNode }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 64 64">
      {children}
    </svg>
  )
}

export function WaterIcon({ fg, bg, size }: IconProps) {
  return (
    <Icon size={size}>
      <path d="M32 5C24 16 12 29 12 41a20 20 0 0 0 40 0C52 29 40 16 32 5Z" fill={fg} />
      <path d="M21 42a11 11 0 0 0 9 10" fill="none" stroke={bg} strokeWidth="4" strokeLinecap="round" />
    </Icon>
  )
}

export function RestIcon({ fg, bg, size }: IconProps) {
  return (
    <Icon size={size}>
      <circle cx="30" cy="35" r="23" fill={fg} />
      <circle cx="45" cy="22" r="18" fill={bg} />
      <circle cx="51" cy="14" r="3.5" fill={fg} />
      <circle cx="57" cy="27" r="2.5" fill={fg} />
    </Icon>
  )
}

export function DietIcon({ fg, bg, size }: IconProps) {
  return (
    <Icon size={size}>
      <rect x="4" y="8" width="2.6" height="14" rx="1.3" fill={fg} />
      <rect x="7.7" y="8" width="2.6" height="14" rx="1.3" fill={fg} />
      <rect x="11.4" y="8" width="2.6" height="14" rx="1.3" fill={fg} />
      <rect x="4" y="18" width="10" height="6" rx="3" fill={fg} />
      <rect x="7" y="22" width="4" height="34" rx="2" fill={fg} />
      <circle cx="32" cy="32" r="15.5" fill={fg} />
      <circle cx="32" cy="32" r="11" fill="none" stroke={bg} strokeWidth="2.5" />
      <path d="M32 21V32M21 32H43" stroke={bg} strokeWidth="2.5" strokeLinecap="round" />
      <path d="M53 8C58.5 10.5 60 21 59 30H57V54A2 2 0 0 1 53 54Z" fill={fg} />
    </Icon>
  )
}

export function WordsIcon({ fg, bg, size }: IconProps) {
  return (
    <Icon size={size}>
      <path
        d="M18 9H46A10 10 0 0 1 56 19V35A10 10 0 0 1 46 45H29L16 56V45.2A10 10 0 0 1 8 35V19A10 10 0 0 1 18 9Z"
        fill={fg}
      />
      <path
        d="M32 37C27 33.5 22 30 22 24.5A5.5 5.5 0 0 1 32 22A5.5 5.5 0 0 1 42 24.5C42 30 37 33.5 32 37Z"
        fill={bg}
      />
    </Icon>
  )
}

export function FitnessIcon({ fg, size }: IconProps) {
  return (
    <Icon size={size}>
      <rect x="4" y="23" width="9" height="18" rx="3" fill={fg} />
      <rect x="13" y="15" width="9" height="34" rx="3" fill={fg} />
      <rect x="22" y="28.5" width="20" height="7" fill={fg} />
      <rect x="42" y="15" width="9" height="34" rx="3" fill={fg} />
      <rect x="51" y="23" width="9" height="18" rx="3" fill={fg} />
    </Icon>
  )
}

export function PhysicalIcon({ fg, size = 32 }: IconProps) {
  return (
    <Icon size={size}>
      <path d="M37 4 14 36H30L25 60 50 26H34Z" fill={fg} />
    </Icon>
  )
}

export function MentalIcon({ fg, size = 32 }: IconProps) {
  return (
    <Icon size={size}>
      <path
        d="M32 5A19 19 0 0 0 20.5 39.3C22.6 41.2 23.5 43.4 23.5 46H40.5C40.5 43.4 41.4 41.2 43.5 39.3A19 19 0 0 0 32 5Z"
        fill={fg}
      />
      <rect x="24" y="49.5" width="16" height="5" rx="2.5" fill={fg} />
      <rect x="27.5" y="57" width="9" height="4" rx="2" fill={fg} />
    </Icon>
  )
}

export function FinancialIcon({ fg, bg, size = 32 }: IconProps) {
  return (
    <Icon size={size}>
      <circle cx="32" cy="32" r="27" fill={fg} />
      <circle cx="32" cy="32" r="20" fill="none" stroke={bg} strokeWidth="3" />
      <path
        d="M38.5 25.5C37.6 23.3 35.2 22 32 22 28.1 22 25.5 24 25.5 27 25.5 30.2 28.5 31.2 32 32 35.8 32.9 38.5 34 38.5 37.3 38.5 40.4 35.7 42 32 42 28.8 42 26.2 40.6 25.5 38.3M32 17.5V22M32 42V46.5"
        fill="none"
        stroke={bg}
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Icon>
  )
}

/** The arrow on the links between the two pages. */
export function Arrow() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: "none" }}
    >
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  )
}

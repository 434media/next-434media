/**
 * The two drawings each page shares with its share card: the Believe sunrise
 * and the Five Things handprint.
 */

export const SUN_VIEWBOX = "0 0 390 128"
export const SUN_RAYS = [
  "M289.66 102.64 312.84 96.43",
  "M270.07 65.01 288.45 49.58",
  "M236.41 39.18 246.56 17.43",
  "M195 30 195 6",
  "M153.59 39.18 143.44 17.43",
  "M119.93 65.01 101.55 49.58",
  "M100.34 102.64 77.16 96.43",
]
export const SUN_DISC = "M111 128A84 84 0 0 1 279 128Z"
export const PAPER = "#f5efe3"

/** The five colours of the Five Things, in order: water, rest, balanced diet, words and manners, fitness. */
export const FIVE_COLOURS = ["#1e6baa", "#2e2a5e", "#357020", "#e8590c", "#f2b705"] as const

/** The sunrise as a standalone SVG document, for the share card. */
export function sunriseSvg(width: number, height: number): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${SUN_VIEWBOX}">` +
    `<g stroke="${PAPER}" stroke-width="10" stroke-linecap="round">` +
    SUN_RAYS.map((d) => `<path d="${d}"/>`).join("") +
    `</g><path d="${SUN_DISC}" fill="${PAPER}"/></svg>`
  )
}

/**
 * The Five Things handprint: the mark of the Five Things.
 *
 * Drawn for these pages on 2026-12-12 to the pose the founder chose (slim
 * splayed fingers, the thumb out low to the left, knuckle breaks), from its own
 * shapes rather than traced from his reference image. Palm, then index,
 * middle, ring, pinky and thumb; the creases are cut out with a mask and the
 * edge is roughened like a print.
 */

export const HAND_RED = "#d23832"

export const HAND_VIEWBOX = "-6 0 496 556"

export const HAND_PATHS = [
  "M196 250C203.7 245 226.8 248 240 250C253.2 252 261.7 260 275 262C288.3 264 307.2 260.7 320 262C332.8 263.3 341.3 267 352 270C362.7 273 376.7 275.7 384 280C391.3 284.3 391 292.3 396 296C401 299.7 408.3 300.3 414 302C419.7 303.7 428 301.3 430 306C432 310.7 427.5 321 426 330C424.5 339 422.3 349.7 421 360C419.7 370.3 418.8 382.7 418 392C417.2 401.3 417 409.3 416 416C415 422.7 413.8 426.7 412 432C410.2 437.3 407.5 442.7 405 448C402.5 453.3 399.5 458.7 397 464C394.5 469.3 392.5 474.7 390 480C387.5 485.3 385 491 382 496C379 501 375.7 506 372 510C368.3 514 364.2 517 360 520C355.8 523 352 525.2 347 528C342 530.8 335.7 534.3 330 537C324.3 539.7 319.7 541.8 313 544C306.3 546.2 297.5 549 290 550C282.5 551 274.7 550.7 268 550C261.3 549.3 255.5 548 250 546C244.5 544 239.7 540.8 235 538C230.3 535.2 228 532 222 529C216 526 205.3 523 199 520C192.7 517 189.2 514.7 184 511C178.8 507.3 173.3 502.8 168 498C162.7 493.2 157.3 487.3 152 482C146.7 476.7 141.3 472 136 466C130.7 460 119.3 453.7 120 446C120.7 438.3 132.5 427.3 140 420C147.5 412.7 157.7 407.3 165 402C172.3 396.7 181.5 393.7 184 388C186.5 382.3 180.8 374.3 180 368C179.2 361.7 177.7 356.3 179 350C180.3 343.7 184.5 337.3 188 330C191.5 322.7 199 314.3 200 306C201 297.7 194.7 289.3 194 280C193.3 270.7 188.3 255 196 250Z",
  "M190.3 275.8L160.7 59C159.1 48.9 166 39.4 176 37.7C186.1 36.1 195.6 43 197.3 53L237.7 268.2C239.8 281.2 230.9 293.6 217.8 295.7C204.8 297.8 192.4 288.9 190.3 275.8Z",
  "M264.5 277.9L267 21.9C267 10.3 276.5 1 288.1 1C299.7 1 309 10.5 309 22.1L309.5 278.1C309.5 290.5 299.3 300.5 286.9 300.5C274.5 300.5 264.5 290.3 264.5 277.9Z",
  "M329.7 281.4L360.6 52.7C361.9 42.5 371.2 35.4 381.3 36.6C391.5 37.9 398.6 47.2 397.4 57.3L370.3 286.6C368.9 297.8 358.7 305.8 347.4 304.3C336.2 302.9 328.2 292.7 329.7 281.4Z",
  "M394.3 308.2L444.7 146.9C447.6 137.4 457.6 131.9 467.1 134.7C476.6 137.6 482.1 147.6 479.3 157.1L433.7 319.8C430.4 330.7 419 336.9 408.2 333.7C397.3 330.4 391.1 319 394.3 308.2Z",
  "M153.9 472.7L7.4 324.1C-0.9 316 -1.2 302.7 6.9 294.4C15 286.1 28.3 285.8 36.6 293.9L190.1 435.3C200.4 445.3 200.7 461.7 190.7 472.1C180.7 482.4 164.3 482.7 153.9 472.7Z",
]

export const HAND_CREASES =
  "M159.2 105.8L181.5 102.1M224.6 152.8L177.8 160.4M176.4 242.6L221 235.4M258 73.1L281.4 73.2M317.6 73.3L305.9 73.3M317.9 142.4L274.5 142.3M256.2 224.1L302.7 224.3M398.7 111L376.1 108.1M336.5 172.9L361.7 176.1M382.9 248.6L339.9 243.2M424 188.3L447.2 195.2M461.2 250.4L427.7 240.5M392.6 286.5L425.6 296.3M82.7 324.3L57.9 349.9M88.6 420.2L113.7 394.3M198 398L216 411M354 273L370 278"

/** The drawing as a standalone SVG document, for the share card. */
export function handprintSvg(width: number, height: number): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${HAND_VIEWBOX}">` +
    `<defs><filter id="e" x="-4%" y="-4%" width="108%" height="108%">` +
    `<feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves="2" seed="4"/>` +
    `<feDisplacementMap in="SourceGraphic" scale="6" xChannelSelector="R" yChannelSelector="G"/></filter>` +
    `<mask id="c" maskUnits="userSpaceOnUse" x="-6" y="0" width="496" height="556">` +
    `<rect x="-6" width="496" height="556" fill="#fff"/>` +
    `<path d="${HAND_CREASES}" stroke="#000" stroke-width="7" stroke-linecap="round" fill="none"/></mask></defs>` +
    `<g filter="url(#e)"><g mask="url(#c)" fill="${HAND_RED}">` +
    HAND_PATHS.map((d) => `<path d="${d}"/>`).join("") +
    `</g></g></svg>`
  )
}

import { ImageResponse } from "next/og"
import { OG_SIZE, cardFonts, svgDataUri } from "../_components/og"
import { FIVE_COLOURS, handprintSvg } from "../_components/shapes"

// Five Things' share card, in the page's own look: the FIVE THINGS lockup with
// its handprint behind the E, "aka The Foundational Five", and the five
// colours along the bottom. The lockup is the page's, at 290/170 of its size.
export const runtime = "nodejs"
export const alt = "Five Things, aka The Foundational Five, with a red handprint"
export const size = OG_SIZE
export const contentType = "image/png"

const K = 290 / 170
const LEFT = 72
const TOP = 40

export default async function OpengraphImage() {
  const fonts = await cardFonts("FIVETHINGS", "aka The Foundational Five")
  const handW = Math.round(208.5 * K)
  const handH = Math.round(234 * K)
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          position: "relative",
          background: "#f5efe3",
          color: "#1b1712",
        }}
      >
        <img
          alt=""
          src={svgDataUri(handprintSvg(handW, handH))}
          width={handW}
          height={handH}
          style={{ position: "absolute", left: LEFT + 143.5 * K, top: TOP - 7 * K }}
        />
        <div
          style={{
            position: "absolute",
            left: LEFT,
            top: TOP,
            fontFamily: "Anton",
            fontSize: 170 * K,
            lineHeight: 0.86,
            letterSpacing: 0.5 * K,
          }}
        >
          FIVE
        </div>
        <div
          style={{
            position: "absolute",
            left: LEFT + 5 * K,
            top: TOP + 146.2 * K,
            fontFamily: "Anton",
            fontSize: 64 * K,
            lineHeight: 1,
            letterSpacing: 0.5 * K,
          }}
        >
          THINGS
        </div>
        <div
          style={{
            position: "absolute",
            left: LEFT,
            top: 456,
            fontFamily: "Atkinson Hyperlegible",
            fontWeight: 700,
            fontSize: 44,
          }}
        >
          aka The Foundational Five
        </div>
        <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 24, display: "flex" }}>
          {FIVE_COLOURS.map((c) => (
            <div key={c} style={{ flex: 1, background: c }} />
          ))}
        </div>
      </div>
    ),
    { ...OG_SIZE, fonts },
  )
}

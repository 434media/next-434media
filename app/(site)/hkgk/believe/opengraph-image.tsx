import { ImageResponse } from "next/og"
import { OG_SIZE, cardFonts, svgDataUri } from "../_components/og"
import { sunriseSvg } from "../_components/shapes"

// Believe's share card, in the page's own look: the orange header, the
// headline, the line under it and the rising sun.
export const runtime = "nodejs"
export const alt = "Believe. Three things to believe when life doesn’t go your way."
export const size = OG_SIZE
export const contentType = "image/png"

const HEADLINE = "BELIEVE."
const LINE = "Three things to believe when life doesn’t go your way."

export default async function OpengraphImage() {
  const fonts = await cardFonts(HEADLINE, LINE)
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          position: "relative",
          background: "#e8590c",
          color: "#1b1712",
          padding: "64px 72px",
        }}
      >
        <div style={{ fontFamily: "Anton", fontSize: 240, lineHeight: 0.9, letterSpacing: 2 }}>{HEADLINE}</div>
        <div
          style={{
            fontFamily: "Atkinson Hyperlegible",
            fontWeight: 700,
            fontSize: 46,
            lineHeight: 1.25,
            marginTop: 28,
            maxWidth: 620,
          }}
        >
          {LINE}
        </div>
        <img
          alt=""
          src={svgDataUri(sunriseSvg(702, 230))}
          width={702}
          height={230}
          style={{ position: "absolute", right: -24, bottom: 0 }}
        />
      </div>
    ),
    { ...OG_SIZE, fonts },
  )
}

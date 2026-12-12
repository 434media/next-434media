/**
 * What the two share cards need beyond the drawings: their size and their type.
 *
 * The cards are in the pages' own look, not the shared 434 card
 * (lib/og/card.tsx), as the pages themselves are. Anton and Atkinson
 * Hyperlegible are fetched from Google Fonts when the card is built, as
 * next/font fetches them for the pages, cut down to the characters the card
 * draws. The fetch is cached, so the cards stay static.
 */

export const OG_SIZE = { width: 1200, height: 630 }

async function googleFont(family: string, text: string): Promise<ArrayBuffer> {
  const cssUrl = `https://fonts.googleapis.com/css2?family=${family}&text=${encodeURIComponent(text)}`
  const css = await fetch(cssUrl, { cache: "force-cache" }).then((r) => r.text())
  const fontUrl = css.match(/src: url\((.+?)\) format\('(?:opentype|truetype)'\)/)?.[1]
  if (!fontUrl) throw new Error(`HKGK share card: Google Fonts returned no font file for ${family}`)
  const res = await fetch(fontUrl, { cache: "force-cache" })
  if (!res.ok) throw new Error(`HKGK share card: ${family} font fetch failed (${res.status})`)
  return res.arrayBuffer()
}

/** Anton for the display words, Atkinson Hyperlegible Bold for the rest. */
export async function cardFonts(displayText: string, bodyText: string) {
  const [display, body] = await Promise.all([
    googleFont("Anton", displayText),
    googleFont("Atkinson+Hyperlegible:wght@700", bodyText),
  ])
  return [
    { name: "Anton", data: display, weight: 400 as const, style: "normal" as const },
    { name: "Atkinson Hyperlegible", data: body, weight: 700 as const, style: "normal" as const },
  ]
}

export function svgDataUri(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`
}

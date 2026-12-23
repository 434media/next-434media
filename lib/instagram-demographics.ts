import type { InstagramAudienceLists, InstagramDemographics } from "@/types/instagram-insights"

/**
 * The audience panel's data (countries, cities, age and gender), for all four brand routes: the people who engaged, and
 * the followers. Meta describes engaged people only from about 100 of them in the window, and followers from 100, so a
 * small account often has only followers.
 *
 * Meta requires `timeframe` on `engaged_audience_demographics` and does not take `since` or `until` there. Since v20.0
 * it accepts only `this_month` (the last 30 days) and `this_week` (the last 7), so the panel covers 30 days, not 90.
 * https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights
 */
export const DEMOGRAPHICS_TIMEFRAME = "this_month"
export const DEMOGRAPHICS_PERIOD = "last_30_days"

/** Reads the account's `/insights` with these parameters. Each route passes its own, so no token reaches this file. */
export type FetchInsights = (params: Record<string, string>) => Promise<unknown>

type Row = { dimension_values?: string[]; value?: number }

// Meta names the window in each row, before the country or age: ["THIS_MONTH", "US"].
const isWindowName = (v: unknown) => /^(LAST|PREV|THIS)_/i.test(String(v))

/** The rows of one answer, and where each breakdown sits in a row. Older answers list `values` instead. */
function rowsOf(response: unknown): { keys: string[]; rows: Row[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const metric = (response as any)?.data?.[0]
  const breakdown = metric?.total_value?.breakdowns?.[0]
  if (Array.isArray(breakdown?.results)) return { keys: breakdown.dimension_keys ?? [], rows: breakdown.results }
  if (!Array.isArray(metric?.values)) return { keys: [], rows: [] }
  const rows = metric.values.flatMap((v: { value?: unknown }) =>
    v.value && typeof v.value === "object"
      ? Object.entries(v.value).map(([key, value]) => ({ dimension_values: [key], value: Number(value) }))
      : [],
  )
  return { keys: [], rows }
}

const byValue = (a: { value: number }, b: { value: number }) => b.value - a.value

export function parseBreakdown(response: unknown, key: "country" | "city"): Array<{ dimension: string; value: number }> {
  const { keys, rows } = rowsOf(response)
  const at = keys.indexOf(key)
  return rows
    .map((r) => {
      const dims = r.dimension_values ?? []
      return { dimension: (at >= 0 ? dims[at] : dims.find((d) => d && !isWindowName(d))) ?? "", value: r.value || 0 }
    })
    .filter((r) => r.dimension && r.value > 0)
    .sort(byValue)
}

export function parseAgeGender(response: unknown): Array<{ age: string; gender: string; value: number }> {
  const { keys, rows } = rowsOf(response)
  const ageAt = keys.indexOf("age")
  const genderAt = keys.indexOf("gender")
  return rows
    .map((r) => {
      const dims = r.dimension_values ?? []
      const value = r.value || 0
      if (ageAt >= 0 && genderAt >= 0) return { age: dims[ageAt] ?? "", gender: dims[genderAt] || "U", value }
      // Without the keys, tell them apart by shape: an age has a digit ("18-24", "65+"), a gender is one letter.
      const parts = dims.flatMap((d) => d.split(",")).map((d) => d.trim()).filter((d) => d && !isWindowName(d))
      return {
        age: parts.find((d) => /^\d+([-–]\d+|\+)$/.test(d)) ?? "",
        gender: parts.find((d) => /^[MFU]$/i.test(d))?.toUpperCase() ?? "U",
        value,
      }
    })
    .filter((r) => r.age && r.value > 0)
    .sort(byValue)
}

/** Meta's refusal when an audience is too small to describe. The routes put Meta's own words in the error's message. */
const isTooFew = (reason: unknown) => /not enough users/i.test(reason instanceof Error ? reason.message : String(reason))

const hasRows = (lists: InstagramAudienceLists) =>
  lists.countries.length > 0 || lists.cities.length > 0 || lists.age_gender.length > 0

/**
 * One failed request leaves its own list empty. "Not enough users" is an answer (no data), not a failure. With nothing
 * to show for either audience, any other failure is thrown, so the panel never blames the account's size for it.
 */
export async function loadInstagramDemographics(fetchInsights: FetchInsights): Promise<InstagramDemographics> {
  const read = async (params: Record<string, string>) => {
    const answers = await Promise.allSettled(
      ["country", "city", "age,gender"].map((breakdown) =>
        fetchInsights({ period: "lifetime", metric_type: "total_value", ...params, breakdown }),
      ),
    )
    const failures = answers.flatMap((a) => (a.status === "rejected" && !isTooFew(a.reason) ? [a.reason] : []))
    for (const f of failures) console.error(`[Demographics] ${params.metric} fetch error:`, f)
    const [country, city, ageGender] = answers.map((a) => (a.status === "fulfilled" ? a.value : null))
    const lists: InstagramAudienceLists = {
      countries: parseBreakdown(country, "country").slice(0, 15),
      cities: parseBreakdown(city, "city").slice(0, 15),
      age_gender: parseAgeGender(ageGender).slice(0, 20),
    }
    return { lists, failures }
  }

  // Followers are counted as of now, so that metric takes no window.
  const [engaged, followers] = await Promise.all([
    read({ metric: "engaged_audience_demographics", timeframe: DEMOGRAPHICS_TIMEFRAME }),
    read({ metric: "follower_demographics" }),
  ])
  const failures = [...engaged.failures, ...followers.failures]
  if (failures.length && !hasRows(engaged.lists) && !hasRows(followers.lists)) throw failures[0]

  return {
    engaged_audience: engaged.lists,
    follower_demographics: hasRows(followers.lists) ? followers.lists : null,
  }
}

/** The one audience the panel shows: engaged people when there are any, otherwise followers, otherwise null. */
export function audienceToShow(
  data: InstagramDemographics,
): { source: "engaged" | "followers"; lists: InstagramAudienceLists } | null {
  if (hasRows(data.engaged_audience)) return { source: "engaged", lists: data.engaged_audience }
  if (data.follower_demographics && hasRows(data.follower_demographics)) {
    return { source: "followers", lists: data.follower_demographics }
  }
  return null
}

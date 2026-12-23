import type { InstagramDemographics } from "@/types/instagram-insights"

/**
 * The audience panel's data (countries, cities, age and gender of the people who engaged), for all four brand routes.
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

/** One failed request leaves its list empty. If all three fail there is nothing to show, so it throws. */
export async function loadInstagramDemographics(fetchInsights: FetchInsights): Promise<InstagramDemographics> {
  const base = { period: "lifetime", metric_type: "total_value" }
  const engaged = (breakdown: string) =>
    fetchInsights({ ...base, metric: "engaged_audience_demographics", breakdown, timeframe: DEMOGRAPHICS_TIMEFRAME })

  const answers = await Promise.allSettled([engaged("country"), engaged("city"), engaged("age,gender")])
  const failed = answers.filter((a) => a.status === "rejected")
  for (const f of failed) console.error("[Demographics] Fetch error:", f.reason)
  if (failed.length === answers.length) throw failed[0].reason
  const [country, city, ageGender] = answers.map((a) => (a.status === "fulfilled" ? a.value : null))

  // Followers' countries are extra: some accounts do not have them. This metric takes no `since` or `until` either.
  const followers = await fetchInsights({ ...base, metric: "follower_demographics", breakdown: "country" }).catch(() => null)
  const followerCountries = parseBreakdown(followers, "country")

  return {
    engaged_audience: {
      countries: parseBreakdown(country, "country").slice(0, 15),
      cities: parseBreakdown(city, "city").slice(0, 15),
      age_gender: parseAgeGender(ageGender).slice(0, 20),
    },
    follower_demographics: followerCountries.length ? { countries: followerCountries } : null,
  }
}

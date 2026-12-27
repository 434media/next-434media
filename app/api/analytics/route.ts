import { type NextRequest, NextResponse } from "next/server"
import {
  testAnalyticsConnection,
  getAnalyticsSummary,
  getDailyMetrics,
  getPageViewsData,
  getTrafficSourcesData,
  getDeviceData,
  getGeographicData,
  getRealtimeData,
  getTopEvents,
  getConversionsData,
  getPortfolioSummary,
  getCohortRetention,
  getAnomalies,
  getAvailableProperties,
} from "@/lib/google-analytics"
import { getSearchConsoleQueries } from "@/lib/search-console"
import { getCoreWebVitals, type CruxFormFactor } from "@/lib/crux"
import { validateAnalyticsConfig, getConfigurationStatus } from "@/lib/analytics-config"
import { getSession, requireAdmin } from "@/lib/auth"
import { analyticsEventsForViewer } from "@/lib/deal-amounts"
import { dealViewerOf } from "@/lib/deal-owners"
import { pctChange } from "@/types/analytics"

// Helper function to convert relative dates to YYYY-MM-DD format
function formatDateForGA(dateString: string): string {
  const today = new Date()

  switch (dateString) {
    case "today":
      return today.toISOString().split("T")[0]
    case "yesterday":
      const yesterday = new Date(today)
      yesterday.setDate(yesterday.getDate() - 1)
      return yesterday.toISOString().split("T")[0]
    case "7daysAgo":
      const sevenDaysAgo = new Date(today)
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7)
      return sevenDaysAgo.toISOString().split("T")[0]
    case "30daysAgo":
      const thirtyDaysAgo = new Date(today)
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)
      return thirtyDaysAgo.toISOString().split("T")[0]
    case "90daysAgo":
      const ninetyDaysAgo = new Date(today)
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90)
      return ninetyDaysAgo.toISOString().split("T")[0]
    default:
      // If it's already in YYYY-MM-DD format, return as is
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
        return dateString
      }
      // Default to today if format is unrecognized
      return today.toISOString().split("T")[0]
  }
}

export async function GET(request: NextRequest) {
  console.log("[Analytics API] =================================")
  console.log("[Analytics API] Request received:", request.url)
  console.log("[Analytics API] Method:", request.method)

  // Signed-in admins only, before anything is read: the property list and the configuration status used to answer
  // signed-out requests (found re-reading ADM-4, 2026-11-21).
  const auth = await requireAdmin()
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  try {
    // Properties endpoint just enumerates configured property env vars;
    // it doesn't need the GA4 client or a valid service-account key.
    // Short-circuit it so the dropdown can populate even when other
    // config is incomplete.
    const earlyParams = request.nextUrl.searchParams
    if (earlyParams.get("endpoint") === "properties") {
      const availableProperties = getAvailableProperties()
      return NextResponse.json({
        success: true,
        properties: availableProperties,
        defaultPropertyId: availableProperties[0]?.id,
      })
    }

    // Check configuration first
    console.log("[Analytics API] Checking configuration...")

    const configStatus = getConfigurationStatus()
    console.log("[Analytics API] Configuration status:", {
      configured: configStatus.configured,
      missingVariables: configStatus.missingVariables,
      hasServiceAccountKey: configStatus.hasServiceAccountKey,
      configuredProperties: configStatus.configuredProperties?.length || 0,
    })

    if (!validateAnalyticsConfig()) {
      console.error("[Analytics API] Configuration validation failed:", configStatus.missingVariables)

      return NextResponse.json(
        {
          error: "Google Analytics not configured properly.",
          missingVariables: configStatus.missingVariables,
          configuredProperties: configStatus.configuredProperties || [],
          help: {
            message: "Required environment variables:",
            required: [
              "At least one GA4_PROPERTY_ID or GA4_PROPERTY_ID_* - Your Google Analytics 4 property ID(s)",
              "GOOGLE_SERVICE_ACCOUNT_KEY - Complete JSON service account key (the project ID is read from it), or the keyless GCP_* set (lib/gcp-keyless.ts)",
              "ADMIN_PASSWORD - Password for analytics dashboard access",
            ],
          },
        },
        { status: 400 },
      )
    }

    const searchParams = request.nextUrl.searchParams
    const endpoint = searchParams.get("endpoint")
    const startDateParam = searchParams.get("startDate") || "7daysAgo"
    const endDateParam = searchParams.get("endDate") || "today"
    const propertyIdParam = searchParams.get("propertyId") // Get as string | null
    const propertyId = propertyIdParam || undefined // Convert null to undefined

    // Phase 3d filter spec — applies only to summary / daily-metrics / top-pages.
    // Empty/missing params are treated as "no filter".
    const filters = {
      deviceCategory: searchParams.get("device") || undefined,
      channelGroup: searchParams.get("channel") || undefined,
      country: searchParams.get("country") || undefined,
    }
    const hasFilters = !!(filters.deviceCategory || filters.channelGroup || filters.country)

    console.log("[Analytics API] Request parameters:", {
      endpoint,
      startDateParam,
      endDateParam,
      propertyId,
    })

    // Validate session
    const session = await getSession()
    console.log("[Analytics API] Session validation:", {
      hasSession: !!session,
      userEmail: session?.email,
    })

    if (!session) {
      console.error("[Analytics API] No valid session")
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    // Convert relative dates to proper format
    console.log("[Analytics API] Converting dates...")
    const startDate = formatDateForGA(startDateParam)
    const endDate = formatDateForGA(endDateParam)

    console.log("[Analytics API] Formatted dates:", {
      original: { startDateParam, endDateParam },
      formatted: { startDate, endDate },
    })

    console.log("[Analytics API] Processing endpoint:", endpoint)

    switch (endpoint) {
      case "test-connection":
        console.log("[Analytics API] Testing connection...")
        const connectionStatus = await testAnalyticsConnection(propertyId)
        console.log("[Analytics API] Connection result:", connectionStatus)
        return NextResponse.json(connectionStatus)

      case "properties":
        console.log("[Analytics API] Fetching available properties...")
        const availableProperties = getAvailableProperties()
        console.log("[Analytics API] Available properties:", availableProperties)
        return NextResponse.json({
          success: true,
          properties: availableProperties,
          defaultPropertyId: availableProperties.find((p) => p.isDefault)?.id || availableProperties[0]?.id,
        })

      case "summary":
      case "overview": {
        const summary = await getAnalyticsSummary(startDate, endDate, propertyId, hasFilters ? filters : undefined)

        // Compute period-over-period deltas. Previously hardcoded to 0, which
        // hid the most important signal on the dashboard.
        const prev = summary.previousPeriod
        const enhancedSummary = {
          ...summary,
          activeUsers: summary.totalUsers,
          // Negative bounceRateChange = good (lower is better) — UI can decide
          // how to color it via its `invertChange` prop on that card.
          pageViewsChange: prev ? pctChange(summary.totalPageViews, prev.totalPageViews) : 0,
          sessionsChange: prev ? pctChange(summary.totalSessions, prev.totalSessions) : 0,
          usersChange: prev ? pctChange(summary.totalUsers, prev.totalUsers) : 0,
          newUsersChange: prev ? pctChange(summary.newUsers, prev.newUsers) : 0,
          bounceRateChange: prev ? pctChange(summary.bounceRate, prev.bounceRate) : 0,
          engagementRateChange: prev ? pctChange(summary.engagementRate, prev.engagementRate) : 0,
          engagedSessionsChange: prev ? pctChange(summary.engagedSessions, prev.engagedSessions) : 0,
          averageEngagementTimeChange: prev
            ? pctChange(summary.averageEngagementTime, prev.averageEngagementTime)
            : 0,
        }
        return NextResponse.json(enhancedSummary)
      }

      case "daily-metrics":
      case "chart":
      case "pageviews":
        console.log("[Analytics API] Fetching daily metrics...")
        const dailyMetrics = await getDailyMetrics(startDate, endDate, propertyId, hasFilters ? filters : undefined)
        console.log("[Analytics API] Daily metrics result:", {
          dataLength: dailyMetrics.data.length,
          propertyId: dailyMetrics.propertyId,
        })
        return NextResponse.json(dailyMetrics)

      case "pages":
      case "toppages":
      case "top-pages":
        console.log("[Analytics API] Fetching page views...")
        const pageViews = await getPageViewsData(startDate, endDate, propertyId, hasFilters ? filters : undefined)
        console.log("[Analytics API] Page views result:", {
          dataLength: pageViews.data.length,
          propertyId: pageViews.propertyId,
        })
        return NextResponse.json(pageViews)

      case "referrers":
      case "traffic-sources":
      case "trafficsources":
      case "sources":
        console.log("[Analytics API] Fetching traffic sources...")
        const trafficSources = await getTrafficSourcesData(startDate, endDate, propertyId)
        console.log("[Analytics API] Traffic sources result:", {
          dataLength: trafficSources.data.length,
          propertyId: trafficSources.propertyId,
        })
        return NextResponse.json(trafficSources)

      case "devices":
      case "device-breakdown":
        console.log("[Analytics API] Fetching device data...")
        const deviceData = await getDeviceData(startDate, endDate, propertyId)
        console.log("[Analytics API] Device data result:", {
          dataLength: deviceData.data.length,
          propertyId: deviceData.propertyId,
        })
        return NextResponse.json(deviceData)

      case "geographic":
      case "geography":
      case "geo":
      case "countries":
        console.log("[Analytics API] Fetching geographic data...")
        const geoData = await getGeographicData(startDate, endDate, propertyId)
        console.log("[Analytics API] Geographic data result:", {
          dataLength: geoData.data.length,
          propertyId: geoData.propertyId,
        })
        return NextResponse.json(geoData)

      case "realtime":
      case "real-time":
        console.log("[Analytics API] Fetching realtime data...")
        const realtimeData = await getRealtimeData(propertyId)
        console.log("[Analytics API] Realtime data result:", realtimeData)
        return NextResponse.json(realtimeData)

      case "events":
      case "top-events": {
        const events = await getTopEvents(startDate, endDate, propertyId)
        // The won event counts every won deal and what they are worth: the founder's alone (lib/deal-amounts.ts, TSK-179).
        return NextResponse.json(analyticsEventsForViewer(events, dealViewerOf(session)))
      }

      case "conversions":
      case "key-events": {
        const conversions = await getConversionsData(startDate, endDate, propertyId)
        return NextResponse.json(analyticsEventsForViewer(conversions, dealViewerOf(session)))
      }

      case "portfolio":
      case "portfolio-summary": {
        // Portfolio rollup ignores `propertyId` — it aggregates every
        // configured property in parallel. Date range still applies.
        const portfolio = await getPortfolioSummary(startDate, endDate)
        return NextResponse.json(portfolio)
      }

      case "anomalies":
      case "insights": {
        // Phase 5a — current period vs trailing 3-period baseline. Single
        // GA4 call with 4 date ranges; returns 0–N flagged metrics.
        const anomalies = await getAnomalies(startDate, endDate, propertyId)
        return NextResponse.json(anomalies)
      }

      case "cohort-retention":
      case "cohorts": {
        // Phase 4c — weekly acquisition cohorts × weekly retention buckets.
        // Date range params are ignored — cohorts are derived from "the most
        // recent N completed weeks." Optional ?cohorts=N&weeks=M to tune.
        const cohortsParam = Number.parseInt(searchParams.get("cohorts") ?? "8", 10)
        const weeksParam = Number.parseInt(searchParams.get("weeks") ?? "5", 10)
        const cohortCount = Number.isFinite(cohortsParam) ? Math.min(Math.max(cohortsParam, 2), 12) : 8
        const weeksObserved = Number.isFinite(weeksParam) ? Math.min(Math.max(weeksParam, 2), 12) : 5
        const cohort = await getCohortRetention(propertyId, cohortCount, weeksObserved)
        return NextResponse.json(cohort)
      }

      case "core-web-vitals":
      case "crux": {
        // Phase 4b — Chrome User Experience Report. Date range is ignored —
        // CrUX returns the most recent 28-day rolling window per origin.
        // Optional `?formFactor=PHONE|DESKTOP|TABLET` for device-specific p75.
        if (!propertyId) {
          return NextResponse.json(
            { error: "propertyId required for core-web-vitals endpoint" },
            { status: 400 },
          )
        }
        const ffParam = searchParams.get("formFactor") as CruxFormFactor | null
        const formFactor: CruxFormFactor =
          ffParam === "PHONE" || ffParam === "DESKTOP" || ffParam === "TABLET"
            ? ffParam
            : "ALL_FORM_FACTORS"
        const cwv = await getCoreWebVitals(propertyId, formFactor)
        return NextResponse.json(cwv)
      }

      case "search-queries":
      case "search-console": {
        // Phase 4a — Google Search Console organic-search performance.
        // Returns null when SEARCH_CONSOLE_SITE_<KEY> isn't set for this
        // property; we surface a 200 with `configured: false` so the UI can
        // render its empty state without treating it as an error.
        if (!propertyId) {
          return NextResponse.json(
            { error: "propertyId required for search-queries endpoint" },
            { status: 400 },
          )
        }
        const result = await getSearchConsoleQueries(startDate, endDate, propertyId)
        if (!result) {
          return NextResponse.json({ configured: false, propertyId })
        }
        return NextResponse.json({ configured: true, ...result })
      }

      default:
        console.error("[Analytics API] Invalid endpoint:", endpoint)
        return NextResponse.json(
          {
            error: "Invalid endpoint parameter",
            endpoint: endpoint,
            availableEndpoints: [
              "test-connection",
              "properties",
              "summary",
              "daily-metrics",
              "pages",
              "toppages",
              "referrers",
              "trafficsources",
              "devices",
              "geographic",
              "realtime",
            ],
          },
          { status: 400 },
        )
    }
  } catch (error) {
    console.error("[Analytics API] =================================")
    console.error("[Analytics API] CRITICAL ERROR:")
    console.error("[Analytics API] Error type:", typeof error)
    console.error("[Analytics API] Error constructor:", error?.constructor?.name)
    console.error("[Analytics API] Error message:", error instanceof Error ? error.message : String(error))
    console.error("[Analytics API] Error stack:", error instanceof Error ? error.stack : "No stack trace")
    console.error("[Analytics API] =================================")

    let errorMessage = "Unknown error occurred"
    let statusCode = 500
    let errorType = "unknown"

    if (error instanceof Error) {
      errorMessage = error.message

      // Network connectivity errors
      if (
        error.message.includes("ETIMEDOUT") ||
        error.message.includes("ECONNREFUSED") ||
        error.message.includes("ENOTFOUND") ||
        error.message.includes("UNAVAILABLE") ||
        error.message.includes("No connection established") ||
        error.message.includes("network")
      ) {
        statusCode = 503 // Service Unavailable
        errorType = "network"
        errorMessage = `Network connectivity issue: The server cannot reach Google Analytics API (${error.message}). This may be due to network restrictions on your hosting provider.`
      }
      // Permission errors
      else if (error.message.includes("permission") || error.message.includes("PERMISSION_DENIED")) {
        statusCode = 403
        errorType = "permission"
      }
      // Quota errors
      else if (error.message.includes("quota") || error.message.includes("QUOTA_EXCEEDED")) {
        statusCode = 429
        errorType = "quota"
      }
      // Authentication errors
      else if (error.message.includes("authentication") || error.message.includes("credentials")) {
        statusCode = 401
        errorType = "authentication"
      }
      // Invalid argument errors
      else if (error.message.includes("INVALID_ARGUMENT")) {
        statusCode = 400
        errorType = "invalid_argument"
      }
      // Not found errors
      else if (error.message.includes("NOT_FOUND")) {
        statusCode = 404
        errorType = "not_found"
      }
    }

    const errorResponse = {
      error: errorMessage,
      errorType,
      originalError: error instanceof Error ? error.message : String(error),
      timestamp: new Date().toISOString(),
      // Add helpful information for network errors
      help:
        errorType === "network"
          ? {
              message: "Network connectivity troubleshooting:",
              steps: [
                "Check if your hosting provider allows outbound connections to Google APIs",
                "Verify that your Google Cloud project has the Analytics Data API enabled",
                "Try accessing the Google Analytics dashboard to confirm your account is active",
                "The error may be temporary - try again in a few minutes",
              ],
            }
          : undefined,
    }

    console.log("[Analytics API] Sending error response:", errorResponse)
    return NextResponse.json(errorResponse, { status: statusCode })
  }
}

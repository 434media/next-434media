import type {
  MailchimpAnalyticsSummary,
  MailchimpCampaignPerformanceData,
  MailchimpSubscriberGrowthData,
  MailchimpEngagementData,
  MailchimpGeographicDataItem,
  MailchimpRealtimeData,
  MailchimpConnectionStatus,
  MailchimpProperty,
  MailchimpList,
  MailchimpCampaign,
  MailchimpCampaignPerformanceResponse,
  MailchimpSubscriberGrowthResponse,
  MailchimpEngagementResponse,
  MailchimpGeographicResponse,
  MailchimpListsResponse,
  MailchimpCampaignsResponse,
  MailchimpTag,
  MailchimpTagsResponse,
} from "../types/mailchimp-analytics"
import { getDefaultAudienceId } from "./mailchimp-config"
import { isAlreadyInSegmentRefusal, isNotSubscribedRefusal } from "./mailchimp-push-plan"

// Define a type for the static configuration of Mailchimp properties
interface MailchimpPropertyConfig {
  id: string
  name: string
  key: string
}

// Initialize Mailchimp client
let mailchimpClient: any = null

// Property configuration for the single live Mailchimp audience. (The former
// TXMX audience was removed — its id 404s; TXMX now lives as brand:txmx tags
// within the 434 Media list. See docs/audiences-mailchimp-alignment.md.)
const MAILCHIMP_PROPERTIES_CONFIG: MailchimpPropertyConfig[] = [
  { id: "434media", name: "434 Media", key: "MAILCHIMP_AUDIENCE_ID_434MEDIA" },
]

function getMailchimpClient() {
  if (!mailchimpClient) {
    try {
      const apiKey = process.env.MAILCHIMP_API_KEY
      if (!apiKey) {
        throw new Error("MAILCHIMP_API_KEY environment variable is not set")
      }

      // Extract server prefix from API key (e.g., us1, us2, etc.)
      const serverPrefix = apiKey.split("-")[1]
      if (!serverPrefix) {
        throw new Error("Invalid Mailchimp API key format")
      }

      const baseUrl = `https://${serverPrefix}.api.mailchimp.com/3.0`

      mailchimpClient = {
        apiKey,
        serverPrefix,
        baseUrl,
      }

      console.log("[Mailchimp] Client initialized successfully")
    } catch (error) {
      console.error("[Mailchimp] Failed to initialize client:", error)
      throw error
    }
  }

  return mailchimpClient
}

// Get audience ID from environment variable or use provided audienceId
function getAudienceId(audienceId?: string): string {
  if (audienceId) {
    console.log("[Mailchimp] Using provided audienceId:", audienceId)
    return audienceId
  }

  // Use the single configured 434 Media audience.
  const defaultAudienceId = getDefaultAudienceId()
  if (!defaultAudienceId) {
    throw new Error("No Mailchimp audience ID configured. Please set MAILCHIMP_AUDIENCE_ID_434MEDIA")
  }

  console.log("[Mailchimp] Using default audienceId:", defaultAudienceId)
  return defaultAudienceId
}

// Get all available properties with their configuration status
export async function getAvailableMailchimpProperties(): Promise<MailchimpProperty[]> {
  const properties: MailchimpProperty[] = []

  for (const config of MAILCHIMP_PROPERTIES_CONFIG) {
    const audienceId = process.env[config.key]
    const isConfigured = !!audienceId

    if (isConfigured) {
      try {
        const listData = await makeMailchimpRequest<MailchimpList>(`/lists/${audienceId}`)
        properties.push({
          id: config.id,
          name: config.name,
          isConfigured: true,
          key: config.key,
          list_id: listData.id,
          member_count: listData.stats.member_count,
          campaign_count: listData.stats.campaign_count,
          created_date: listData.date_created,
        })
      } catch (error) {
        console.error(`[Mailchimp] Failed to fetch details for property ${config.name}:`, error)
        properties.push({
          id: config.id,
          name: config.name,
          isConfigured: false,
          key: config.key,
          list_id: "",
          member_count: 0,
          campaign_count: 0,
          created_date: null,
        })
      }
    } else {
      properties.push({
        id: config.id,
        name: config.name,
        isConfigured: false,
        key: config.key,
        list_id: "",
        member_count: 0,
        campaign_count: 0,
        created_date: null,
      })
    }
  }

  return properties
}

/** What makeMailchimpRequest throws when Mailchimp refuses. `body` is set only when the caller's `expected` said yes. */
type MailchimpRequestError = Error & { status: number; body?: string }

// Make authenticated request to Mailchimp API. `expected` names a refusal the caller handles as a normal answer: it is
// logged as info, not as an error, and still thrown, with its body, for the caller to catch.
async function makeMailchimpRequest<T>(
  endpoint: string,
  options?: { method?: string; body?: object; expected?: (status: number, body: string) => boolean },
): Promise<T> {
  const client = getMailchimpClient()
  const url = `${client.baseUrl}${endpoint}`
  const method = options?.method || "GET"

  console.log(`[Mailchimp] Making ${method} request to: ${url}`)

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${client.apiKey}`,
      "Content-Type": "application/json",
    },
    ...(options?.body && { body: JSON.stringify(options.body) }),
  })

  if (!response.ok) {
    const errorText = await response.text()
    const expected = options?.expected?.(response.status, errorText) ?? false
    // 404 on /lists/{id} is the expected outcome when an env-configured
    // audience has been deleted from Mailchimp. Demote to debug so stale
    // env vars don't spam the error log; the caller can still detect
    // the 404 via the attached `status` property on the thrown error.
    if (response.status === 404) {
      console.debug(`[Mailchimp] ${endpoint} returned 404 (audience may have been deleted)`)
    } else if (expected) {
      console.info(`[Mailchimp] ${endpoint} answered ${response.status}, an answer its caller handles`)
    } else {
      console.error(`[Mailchimp] API Error: ${response.status} - ${errorText}`)
    }
    const err = new Error(
      `Mailchimp API Error: ${response.status} - ${response.statusText}`,
    ) as MailchimpRequestError
    err.status = response.status
    if (expected) err.body = errorText
    throw err
  }

  const data = await response.json()
  console.log(`[Mailchimp] Request successful, received ${JSON.stringify(data).length} characters`)

  return data as T
}

// Test connection to Mailchimp API
export async function testMailchimpConnection(audienceId?: string): Promise<MailchimpConnectionStatus> {
  try {
    console.log("[Mailchimp] Testing connection...")

    const targetAudienceId = getAudienceId(audienceId)

    // Test with a simple ping request
    await makeMailchimpRequest("/ping")

    // Test audience access
    const audienceData = await makeMailchimpRequest<MailchimpList>(`/lists/${targetAudienceId}`)

    console.log("[Mailchimp] Connection test successful")

    const availableProperties = await getAvailableMailchimpProperties()

    return {
      success: true,
      configured: true,
      connected: true,
      listId: targetAudienceId,
      listName: audienceData.name,
      memberCount: audienceData.stats?.member_count || 0,
      apiKey: process.env.MAILCHIMP_API_KEY?.substring(0, 8) + "...",
      serverPrefix: getMailchimpClient().serverPrefix,
      availableProperties: availableProperties,
      defaultListId: getDefaultAudienceId(),
    }
  } catch (error) {
    console.error("[Mailchimp] Connection test failed:", error)
    const availableProperties = await getAvailableMailchimpProperties()
    return {
      success: false,
      configured: false,
      connected: false,
      error: error instanceof Error ? error.message : String(error),
      availableProperties: availableProperties,
      defaultListId: getDefaultAudienceId(),
    }
  }
}

// Get analytics summary
export async function getMailchimpAnalyticsSummary(
  startDate: string,
  endDate: string,
  audienceId?: string,
): Promise<MailchimpAnalyticsSummary> {
  console.log("[Mailchimp] getMailchimpAnalyticsSummary called with:", { startDate, endDate, audienceId })

  try {
    const targetAudienceId = getAudienceId(audienceId)

    // Format dates for Mailchimp API
    const sinceSendTime = new Date(`${startDate}T00:00:00Z`).toISOString()
    const beforeSendTime = new Date(`${endDate}T23:59:59Z`).toISOString()

    // Get audience information
    const audienceData = await makeMailchimpRequest<MailchimpList>(`/lists/${targetAudienceId}`)

    // Get recent campaigns for the date range
    const campaignsData = await makeMailchimpRequest<{ campaigns: MailchimpCampaign[]; total_items: number }>(
      `/campaigns?list_id=${targetAudienceId}&status=sent&since_send_time=${sinceSendTime}&before_send_time=${beforeSendTime}&count=100&fields=campaigns.report_summary,campaigns.send_time,total_items`,
    )

    // Calculate summary metrics from campaigns
    let totalEmailsSent = 0
    let totalOpens = 0
    let totalClicks = 0
    let totalUnsubscribes = 0
    let totalBounces = 0

    if (campaignsData.campaigns && campaignsData.campaigns.length > 0) {
      for (const campaign of campaignsData.campaigns) {
        if (campaign.report_summary) {
          totalEmailsSent += campaign.report_summary.emails_sent || 0
          totalOpens += campaign.report_summary.opens || 0
          totalClicks += campaign.report_summary.clicks || 0
          totalUnsubscribes += campaign.report_summary.unsubscribed || 0
          totalBounces += campaign.report_summary.bounces || 0
        }
      }
    }

    const averageOpenRate = totalEmailsSent > 0 ? (totalOpens / totalEmailsSent) * 100 : 0
    const averageClickRate = totalEmailsSent > 0 ? (totalClicks / totalEmailsSent) * 100 : 0
    const unsubscribeRate = totalEmailsSent > 0 ? (totalUnsubscribes / totalEmailsSent) * 100 : 0
    const averageBounceRate = totalEmailsSent > 0 ? (totalBounces / totalEmailsSent) * 100 : 0

    return {
      totalSubscribers: audienceData.stats?.member_count || 0,
      subscribersChange: 0,
      totalCampaigns: campaignsData.total_items || 0,
      campaignsChange: 0,
      totalEmailsSent,
      emailsSentChange: 0,
      totalOpens,
      opensChange: 0,
      totalClicks,
      clicksChange: 0,
      averageOpenRate,
      openRateChange: 0,
      averageClickRate,
      clickRateChange: 0,
      unsubscribeRate,
      unsubscribeRateChange: 0,
      averageBounceRate,
      bounceRateChange: 0,
      totalRevenue: 0,
      revenueChange: 0,
      listId: targetAudienceId,
      listName: audienceData.name,
      campaignCount: campaignsData.total_items || 0,
      lastCampaignDate:
        campaignsData.campaigns && campaignsData.campaigns.length > 0 ? campaignsData.campaigns[0].send_time : null,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpAnalyticsSummary:", error)
    throw error
  }
}

// Get campaign performance data
export async function getMailchimpCampaignPerformance(
  startDate: string,
  endDate: string,
  audienceId?: string,
): Promise<MailchimpCampaignPerformanceResponse> {
  console.log("[Mailchimp] getMailchimpCampaignPerformance called with:", { startDate, endDate, audienceId })

  try {
    const targetAudienceId = getAudienceId(audienceId)

    // Format dates for Mailchimp API
    const sinceSendTime = new Date(`${startDate}T00:00:00Z`).toISOString()
    const beforeSendTime = new Date(`${endDate}T23:59:59Z`).toISOString()

    // Get campaigns for the date range
    const campaignsData = await makeMailchimpRequest<{ campaigns: MailchimpCampaign[]; total_items: number }>(
      `/campaigns?list_id=${targetAudienceId}&status=sent&since_send_time=${sinceSendTime}&before_send_time=${beforeSendTime}&count=100&sort_field=send_time&sort_dir=ASC&fields=campaigns.id,campaigns.settings.title,campaigns.send_time,campaigns.report_summary,total_items`,
    )

    const data: MailchimpCampaignPerformanceData[] = []

    if (campaignsData.campaigns) {
      for (const campaign of campaignsData.campaigns) {
        if (campaign.report_summary && campaign.send_time) {
          const sendDate = new Date(campaign.send_time).toISOString().split("T")[0]

          data.push({
            date: sendDate,
            campaignId: campaign.id,
            campaignTitle: campaign.settings?.title || "Untitled Campaign",
            emailsSent: campaign.report_summary.emails_sent || 0,
            opens: campaign.report_summary.opens || 0,
            clicks: campaign.report_summary.clicks || 0,
            unsubscribes: campaign.report_summary.unsubscribed || 0,
            bounces: campaign.report_summary.bounces || 0,
            openRate: campaign.report_summary.open_rate || 0,
            clickRate: campaign.report_summary.click_rate || 0,
          })
        }
      }
    }

    return {
      data,
      listId: targetAudienceId,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpCampaignPerformance:", error)
    throw error
  }
}

// Get subscriber growth data
export async function getMailchimpSubscriberGrowth(
  startDate: string,
  endDate: string,
  audienceId?: string,
): Promise<MailchimpSubscriberGrowthResponse> {
  console.log("[Mailchimp] getMailchimpSubscriberGrowth called with:", { startDate, endDate, audienceId })

  try {
    const targetAudienceId = getAudienceId(audienceId)

    // Get audience growth history
    const growthData = await makeMailchimpRequest<{
      history: {
        month: string
        subscribed: number
        unsubscribed: number
        existing: number
      }[]
    }>(`/lists/${targetAudienceId}/growth-history?since=${startDate}&until=${endDate}&count=100`)

    const data: MailchimpSubscriberGrowthData[] = []

    if (growthData.history) {
      for (const entry of growthData.history) {
        data.push({
          date: entry.month,
          subscribes: entry.subscribed || 0,
          unsubscribes: entry.unsubscribed || 0,
          netGrowth: (entry.subscribed || 0) - (entry.unsubscribed || 0),
          totalSubscribers: entry.existing || 0,
        })
      }
    }

    // Sort by date
    data.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())

    return {
      data,
      listId: targetAudienceId,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpSubscriberGrowth:", error)
    throw error
  }
}

// Get engagement data
export async function getMailchimpEngagementData(
  startDate: string,
  endDate: string,
  audienceId?: string,
): Promise<MailchimpEngagementResponse> {
  console.log("[Mailchimp] getMailchimpEngagementData called with:", { startDate, endDate, audienceId })

  try {
    const targetAudienceId = getAudienceId(audienceId)

    // Format dates for Mailchimp API
    const sinceSendTime = new Date(`${startDate}T00:00:00Z`).toISOString()
    const beforeSendTime = new Date(`${endDate}T23:59:59Z`).toISOString()

    // Get campaigns and their engagement metrics
    const campaignsData = await makeMailchimpRequest<{ campaigns: MailchimpCampaign[]; total_items: number }>(
      `/campaigns?list_id=${targetAudienceId}&status=sent&since_send_time=${sinceSendTime}&before_send_time=${beforeSendTime}&count=100&fields=campaigns.id,campaigns.settings.title,campaigns.send_time,campaigns.report_summary,total_items`,
    )

    const data: MailchimpEngagementData[] = []

    if (campaignsData.campaigns) {
      for (const campaign of campaignsData.campaigns) {
        if (campaign.report_summary) {
          data.push({
            campaignId: campaign.id,
            campaignTitle: campaign.settings?.title || "Untitled Campaign",
            sendTime: campaign.send_time,
            opens: campaign.report_summary.opens || 0,
            uniqueOpens: campaign.report_summary.unique_opens || 0,
            clicks: campaign.report_summary.clicks || 0,
            uniqueClicks: campaign.report_summary.subscriber_clicks || 0,
            forwards: campaign.report_summary.forwards || 0,
            forwardOpens: campaign.report_summary.forward_opens || 0,
            openRate: campaign.report_summary.open_rate || 0,
            clickRate: campaign.report_summary.click_rate || 0,
          })
        }
      }
    }

    // Sort by send time (most recent first)
    data.sort((a, b) => new Date(b.sendTime).getTime() - new Date(a.sendTime).getTime())

    return {
      data,
      listId: targetAudienceId,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpEngagementData:", error)
    throw error
  }
}

// Get geographic data
export async function getMailchimpGeographicData(audienceId?: string): Promise<MailchimpGeographicResponse> {
  console.log("[Mailchimp] getMailchimpGeographicData called with audienceId:", audienceId)

  try {
    const targetAudienceId = getAudienceId(audienceId)

    // Get audience members with location data
    const membersData = await makeMailchimpRequest<{
      members: { location?: { country_code?: string; country?: string } }[]
    }>(`/lists/${targetAudienceId}/members?count=1000&fields=members.location`)

    const locationCounts: Record<string, { country: string; subscribers: number }> = {}

    if (membersData.members) {
      for (const member of membersData.members) {
        if (member.location && member.location.country_code) {
          const countryCode = member.location.country_code
          const countryName = member.location.country || countryCode

          if (!locationCounts[countryCode]) {
            locationCounts[countryCode] = {
              country: countryName,
              subscribers: 0,
            }
          }
          locationCounts[countryCode].subscribers++
        }
      }
    }

    const data: MailchimpGeographicDataItem[] = Object.values(locationCounts)
      .map((item) => ({
        ...item,
        percentage: 0,
        opens: 0,
        clicks: 0,
        openRate: 0,
        clickRate: 0,
      }))
      .sort((a, b) => b.subscribers - a.subscribers)
      .slice(0, 20) // Top 20 countries

    return {
      data,
      listId: targetAudienceId,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpGeographicData:", error)
    throw error
  }
}

// Get lists data
export async function getMailchimpListsData(): Promise<MailchimpListsResponse> {
  console.log("[Mailchimp] getMailchimpListsData called")

  try {
    const listsData = await makeMailchimpRequest<{ lists: MailchimpList[]; total_items: number }>("/lists?count=100")

    const data: MailchimpList[] = listsData.lists || []

    return {
      data,
      totalLists: listsData.total_items || 0,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpListsData:", error)
    throw error
  }
}

// Get campaigns data with full report summary including bounces and unsubscribes
export async function getMailchimpCampaignsData(
  startDate: string,
  endDate: string,
  audienceId?: string,
): Promise<MailchimpCampaignsResponse> {
  console.log("[Mailchimp] getMailchimpCampaignsData called with:", { startDate, endDate, audienceId })

  try {
    // Format dates for Mailchimp API
    const sinceSendTime = new Date(`${startDate}T00:00:00Z`).toISOString()
    const beforeSendTime = new Date(`${endDate}T23:59:59Z`).toISOString()

    let endpoint = `/campaigns?status=sent&since_send_time=${sinceSendTime}&before_send_time=${beforeSendTime}&count=100&sort_field=send_time&sort_dir=DESC`

    if (audienceId) {
      const targetAudienceId = getAudienceId(audienceId)
      endpoint += `&list_id=${targetAudienceId}`
    }

    console.log("[Mailchimp] Fetching campaigns list...")

    const campaignsData = await makeMailchimpRequest<{ campaigns: MailchimpCampaign[]; total_items: number }>(endpoint)

    const campaignsList: MailchimpCampaign[] = campaignsData.campaigns || []

    // Fetch detailed reports for each campaign to get bounces and unsubscribes
    // The /campaigns endpoint doesn't include these in report_summary
    const campaignsWithReports: MailchimpCampaign[] = await Promise.all(
      campaignsList.map(async (campaign) => {
        try {
          // Fetch the full report for this campaign
          const report = await makeMailchimpRequest<{
            id: string
            emails_sent: number
            opens: { opens_total: number; unique_opens: number; open_rate: number }
            clicks: { clicks_total: number; unique_clicks: number; click_rate: number }
            bounces: { hard_bounces: number; soft_bounces: number; syntax_errors: number }
            unsubscribed: number
            forwards: { forwards_count: number; forwards_opens: number }
            ecommerce: { total_orders: number; total_spent: number; total_revenue: number }
          }>(`/reports/${campaign.id}`)

          // Merge report data into campaign
          return {
            ...campaign,
            report_summary: {
              ...campaign.report_summary,
              emails_sent: report.emails_sent || campaign.report_summary?.emails_sent || 0,
              opens: report.opens?.opens_total || campaign.report_summary?.opens || 0,
              unique_opens: report.opens?.unique_opens || campaign.report_summary?.unique_opens || 0,
              open_rate: report.opens?.open_rate || campaign.report_summary?.open_rate || 0,
              clicks: report.clicks?.clicks_total || campaign.report_summary?.clicks || 0,
              subscriber_clicks: report.clicks?.unique_clicks || campaign.report_summary?.subscriber_clicks || 0,
              click_rate: report.clicks?.click_rate || campaign.report_summary?.click_rate || 0,
              bounces: (report.bounces?.hard_bounces || 0) + (report.bounces?.soft_bounces || 0),
              unsubscribed: report.unsubscribed || 0,
              forwards: report.forwards?.forwards_count || campaign.report_summary?.forwards || 0,
              forward_opens: report.forwards?.forwards_opens || campaign.report_summary?.forward_opens || 0,
              ecommerce: {
                total_orders: report.ecommerce?.total_orders || 0,
                total_spent: report.ecommerce?.total_spent || 0,
                total_revenue: report.ecommerce?.total_revenue || 0,
              }
            }
          }
        } catch (error) {
          console.error(`[Mailchimp] Failed to fetch report for campaign ${campaign.id}:`, error)
          return campaign
        }
      })
    )

    // Log the first campaign's report summary to debug what data we're getting
    if (campaignsWithReports.length > 0 && campaignsWithReports[0].report_summary) {
      console.log("[Mailchimp] Sample campaign report_summary (with detailed report):", {
        campaignId: campaignsWithReports[0].id,
        opens: campaignsWithReports[0].report_summary.opens,
        clicks: campaignsWithReports[0].report_summary.clicks,
        bounces: campaignsWithReports[0].report_summary.bounces,
        unsubscribed: campaignsWithReports[0].report_summary.unsubscribed,
        emails_sent: campaignsWithReports[0].report_summary.emails_sent,
        open_rate: campaignsWithReports[0].report_summary.open_rate,
        click_rate: campaignsWithReports[0].report_summary.click_rate,
      })
    }

    return {
      data: campaignsWithReports,
      totalCampaigns: campaignsData.total_items || 0,
      listId: audienceId ? getAudienceId(audienceId) : undefined,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpCampaignsData:", error)
    throw error
  }
}

// Get realtime data (recent activity)
export async function getMailchimpRealtimeData(audienceId?: string): Promise<MailchimpRealtimeData> {
  console.log("[Mailchimp] getMailchimpRealtimeData called with audienceId:", audienceId)

  try {
    const targetAudienceId = getAudienceId(audienceId)

    // Get recent activity (last 24 hours)
    const yesterday = new Date()
    yesterday.setDate(yesterday.getDate() - 1)
    const yesterdayISO = yesterday.toISOString()

    // Get recent campaigns
    const recentCampaigns = await makeMailchimpRequest<{ campaigns: MailchimpCampaign[]; total_items: number }>(
      `/campaigns?list_id=${targetAudienceId}&status=sent&since_send_time=${yesterdayISO}&count=10&fields=campaigns.report_summary,total_items`,
    )

    // Get recent subscribers (approximation using audience activity)
    const audienceData = await makeMailchimpRequest<MailchimpList>(`/lists/${targetAudienceId}`)

    let recentOpens = 0
    let recentClicks = 0
    let recentCampaignCount = 0

    if (recentCampaigns.campaigns) {
      recentCampaignCount = recentCampaigns.campaigns.length

      for (const campaign of recentCampaigns.campaigns) {
        if (campaign.report_summary) {
          recentOpens += campaign.report_summary.opens || 0
          recentClicks += campaign.report_summary.clicks || 0
        }
      }
    }

    return {
      recentSubscribers: 0, // Mailchimp doesn't provide real-time subscriber data easily
      recentOpens,
      recentClicks,
      recentCampaigns: recentCampaignCount,
      totalSubscribers: audienceData.stats?.member_count || 0,
      listId: targetAudienceId,
      listName: audienceData.name,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpRealtimeData:", error)
    throw error
  }
}

// Get tags/segments for an audience with member counts
// Mailchimp has two concepts: Tags (simple labels) and Segments (saved searches)
// This function fetches BOTH and combines them
export async function getMailchimpTags(audienceId?: string): Promise<MailchimpTagsResponse> {
  console.log("[Mailchimp] getMailchimpTags called with audienceId:", audienceId)

  try {
    const targetAudienceId = getAudienceId(audienceId)

    // Fetch tags using tag-search endpoint with empty name to get all tags
    // Note: This endpoint may not return all tags, so we also fetch segments
    let allTags: MailchimpTag[] = []
    
    try {
      // Try fetching actual tags first
      const tagsData = await makeMailchimpRequest<{
        tags: Array<{ id: number; name: string }>;
        total_items: number
      }>(
        `/lists/${targetAudienceId}/tag-search?count=100`
      )
      
      console.log("[Mailchimp] Tags from tag-search:", tagsData.total_items, "tags")
      
      // Tags from tag-search don't include member_count, we need to fetch each tag's members
      // For efficiency, we'll just add them with 0 count initially
      if (tagsData.tags) {
        allTags = tagsData.tags.map(tag => ({
          id: tag.id,
          name: tag.name,
          member_count: 0, // Will be updated below if we can fetch member counts
          type: 'tag',
        }))
      }
    } catch (tagError) {
      console.log("[Mailchimp] tag-search failed, falling back to segments only:", tagError)
    }

    // Also fetch segments (which includes static segments often used as tags)
    const segmentsData = await makeMailchimpRequest<{
      segments: Array<{ id: number; name: string; member_count: number; type: string; created_at: string; updated_at: string }>;
      total_items: number
    }>(
      `/lists/${targetAudienceId}/segments?count=100&fields=segments.id,segments.name,segments.member_count,segments.type,segments.created_at,segments.updated_at,total_items`
    )

    console.log("[Mailchimp] Segments fetched:", segmentsData.total_items, "segments")
    
    // Log all segments for debugging
    if (segmentsData.segments) {
      console.log("[Mailchimp] All segments:", segmentsData.segments.map(s => `${s.name} (${s.member_count}) [${s.type}]`).join(", "))
    }

    // Add segments to tags list
    const segmentTags: MailchimpTag[] = (segmentsData.segments || []).map(segment => ({
      id: segment.id,
      name: segment.name,
      member_count: segment.member_count || 0,
      type: segment.type || 'saved',
      created_at: segment.created_at,
      updated_at: segment.updated_at,
    }))

    // Combine and deduplicate by name
    const combinedTags = [...allTags]
    for (const segmentTag of segmentTags) {
      const existingIndex = combinedTags.findIndex(t => t.name.toLowerCase() === segmentTag.name.toLowerCase())
      if (existingIndex >= 0) {
        // Update with segment data which has member_count
        combinedTags[existingIndex] = segmentTag
      } else {
        combinedTags.push(segmentTag)
      }
    }

    // Sort by member count descending
    combinedTags.sort((a, b) => (b.member_count || 0) - (a.member_count || 0))

    console.log("[Mailchimp] Final combined tags:", combinedTags.map(t => `${t.name} (${t.member_count})`).join(", "))

    return {
      tags: combinedTags,
      total_items: combinedTags.length,
      listId: targetAudienceId,
      _source: "mailchimp",
    }
  } catch (error) {
    console.error("[Mailchimp] Error in getMailchimpTags:", error)
    // Return empty tags on error instead of throwing
    return {
      tags: [],
      total_items: 0,
      listId: audienceId || '',
      _source: "mailchimp",
    }
  }
}

// Create a new tag (static segment) in Mailchimp
export async function createMailchimpTag(name: string, audienceId?: string): Promise<MailchimpTag | null> {
  console.log("[Mailchimp] createMailchimpTag called with name:", name, "audienceId:", audienceId)
  
  try {
    const targetAudienceId = getAudienceId(audienceId)
    
    // Create a static segment (which acts as a tag in Mailchimp)
    const segmentData = await makeMailchimpRequest<{
      id: number
      name: string
      member_count: number
      type: string
      created_at: string
      updated_at: string
    }>(`/lists/${targetAudienceId}/segments`, {
      method: "POST",
      body: {
        name: name,
        static_segment: [], // Empty array - we'll add members later
      },
    })
    
    console.log("[Mailchimp] Tag created successfully:", segmentData)
    
    return {
      id: segmentData.id,
      name: segmentData.name,
      member_count: segmentData.member_count || 0,
      type: segmentData.type || "static",
      created_at: segmentData.created_at,
      updated_at: segmentData.updated_at,
    }
  } catch (error) {
    console.error("[Mailchimp] Error creating tag:", error)
    return null
  }
}

// ============================================
// SUBSCRIBER MAP (used by /admin/leads to flag rows that are already
// subscribed to a Mailchimp audience).
// ============================================

export interface MailchimpSubscriberAudienceMembership {
  audienceId: string
  audienceName: string
  /** Tags applied to this member in this audience. */
  tags: string[]
  /** Mailchimp status: subscribed | unsubscribed | cleaned | pending | transactional */
  status: string
}

export interface MailchimpSubscriberMapEntry {
  email: string
  /** One entry per audience this member belongs to (multi-audience members
   *  surface as multiple memberships). */
  memberships: MailchimpSubscriberAudienceMembership[]
}

export interface MailchimpSubscriberMapResponse {
  /** Lookup keyed by lowercased email. */
  byEmail: Record<string, MailchimpSubscriberMapEntry>
  /** Total subscribers across all audiences (deduped by email). */
  totalSubscribers: number
  /** Audiences scanned, in order. */
  audiences: Array<{ id: string; name: string; count: number }>
  generatedAt: string
  /**
   * Audiences that could not be read in full: a failed read other than 404, or more members than one page returned
   * (`total_items` above the members read). A consent check must not rely on a map that lists any.
   */
  failedAudiences: string[]
}

// ============================================
// PUSH MEMBERS — write side of the Mailchimp integration.
// Used by /admin/leads bulk "Push to Mailchimp" action.
// ============================================

export interface MailchimpPushMember {
  email: string
  firstName?: string
  lastName?: string
  /** Other merge fields to set, e.g. a stale Source value corrected (staleSourceFix in lib/mailchimp-push-plan.ts). */
  mergeFields?: Record<string, string>
  /** The status a NEW member is created with; overrides the push's own. An existing member's status never changes. */
  status?: "subscribed" | "pending"
}

export type MailchimpMemberStatus = "subscribed" | "pending" | "unsubscribed" | "transactional"

export interface MailchimpPushResult {
  attempted: number
  /** Members that didn't already exist in this audience. */
  newMembers: number
  /** Members already in the audience whose tags were applied (their status and merge fields are left as they are). */
  updatedMembers: number
  /**
   * Members already in the audience that Mailchimp would not tag because they are not subscribed, most often a sign-up not
   * confirmed yet. Not an error: the daily full pass tries them again (TSK-148).
   */
  notSubscribed: number
  /** Per-email errors returned by Mailchimp's batch endpoint. */
  errors: Array<{ email: string; code: string; message: string; field?: string; fieldMessage?: string }>
}

const PUSH_CHUNK_SIZE = 500 // Mailchimp's per-request cap on batch operations

/**
 * Mailchimp's batch-subscribe refusal of an address that is already a member, sent with update_existing:false ("…
 * is already a list member…", ERROR_CONTACT_EXISTS).
 */
export function isAlreadyMemberRefusal(e: { error?: string; error_code?: string }): boolean {
  return e.error_code === "ERROR_CONTACT_EXISTS" || /already a list member/i.test(e.error ?? "")
}

/** Mailchimp's 400 to a tag request when no address in it is subscribed (TSK-148). Any other status or text is an error. */
function isNotSubscribedAnswer(status: number | undefined, body: string | undefined): boolean {
  return status === 400 && isNotSubscribedRefusal(body)
}

/** Tag name → its static segment id, per audience, for this server instance. */
const tagSegmentIds = new Map<string, number>()

/** The static segment (tag) id for a tag name, created when the audience has none by that name. */
async function tagSegmentId(audienceId: string, name: string): Promise<number> {
  const key = `${audienceId}\u0000${name.toLowerCase()}`
  const known = tagSegmentIds.get(key)
  if (known !== undefined) return known
  const data = await makeMailchimpRequest<{ segments?: Array<{ id: number; name: string }> }>(
    `/lists/${audienceId}/segments?type=static&count=1000&fields=segments.id,segments.name`,
  )
  for (const seg of data.segments ?? []) tagSegmentIds.set(`${audienceId}\u0000${seg.name.toLowerCase()}`, seg.id)
  const found = tagSegmentIds.get(key)
  if (found !== undefined) return found
  const created = await makeMailchimpRequest<{ id: number }>(`/lists/${audienceId}/segments`, {
    method: "POST",
    body: { name, static_segment: [] },
  })
  tagSegmentIds.set(key, created.id)
  return created.id
}

/**
 * Batch-add members to an audience with tags applied, never changing an existing member's status.
 *
 * Mailchimp's batch endpoint `POST /lists/{id}` (up to 500 members a request) documents `update_existing` as "Whether
 * this batch operation will change existing members' subscription status", and it has no `status_if_new` (that field
 * belongs to the single-member PUT). So this sends `update_existing: false` (review 2026-12-09, M2): a new address is
 * created with its status (the member's own `status`, else the `status` argument); an existing member is refused as
 * already a member (isAlreadyMemberRefusal), keeps its status, whatever it is (pending, subscribed, unsubscribed,
 * cleaned, transactional), and gets the tags through the tag's static segment (`POST /lists/{id}/segments/{segment}`,
 * members_to_add), which changes nothing else. A pending member therefore stays pending until the person confirms.
 * An existing member's names and other merge fields are not rewritten.
 *
 * Errors are returned per-email rather than thrown, so the caller can surface partial-success cases. A failed request
 * records "request_failed" for each email it carried, which the hourly push retries.
 *
 * Two answers to a tag request are not errors (TSK-148). An address that already carries the tag counts as updated. When no
 * address in the request is subscribed, they are counted in `notSubscribed` and wait for the daily full pass.
 *
 * Status for a new member:
 * - "pending": Mailchimp sends its double opt-in confirmation email; the default for a sign-up (SP-7).
 * - "subscribed": consent given here (an event registrant's explicit opt-in).
 */
export async function pushMembersToMailchimp(
  audienceId: string,
  members: MailchimpPushMember[],
  status: MailchimpMemberStatus,
  tags: string[],
): Promise<MailchimpPushResult> {
  const cleanTags = tags.map((t) => t.trim()).filter(Boolean)
  const result: MailchimpPushResult = {
    attempted: members.length,
    newMembers: 0,
    updatedMembers: 0,
    notSubscribed: 0,
    errors: [],
  }

  // Chunk to respect Mailchimp's 500/request cap
  for (let i = 0; i < members.length; i += PUSH_CHUNK_SIZE) {
    const chunk = members.slice(i, i + PUSH_CHUNK_SIZE)
    const body = {
      members: chunk.map((m) => ({
        email_address: m.email.trim().toLowerCase(),
        status: m.status ?? status,
        merge_fields: {
          ...(m.mergeFields ?? {}),
          ...(m.firstName ? { FNAME: m.firstName } : {}),
          ...(m.lastName ? { LNAME: m.lastName } : {}),
        },
        tags: cleanTags,
      })),
      // Never true: true lets this request change an existing member's status (see above).
      update_existing: false,
    }

    let existing: string[] = []
    try {
      interface BatchResponse {
        new_members?: Array<{ email_address: string }>
        updated_members?: Array<{ email_address: string }>
        // `field` / `field_message` name the merge field a merge-field refusal is about.
        errors?: Array<{ email_address: string; error: string; error_code?: string; field?: string; field_message?: string }>
      }
      const data = await makeMailchimpRequest<BatchResponse>(`/lists/${audienceId}`, {
        method: "POST",
        body,
      })
      result.newMembers += (data.new_members ?? []).length
      for (const err of data.errors ?? []) {
        if (isAlreadyMemberRefusal(err) && err.email_address) {
          existing.push(err.email_address.trim().toLowerCase())
          continue
        }
        result.errors.push({
          email: err.email_address,
          code: err.error_code || "unknown",
          message: err.error || "Unknown error",
          ...(err.field ? { field: err.field } : {}),
          ...(err.field_message ? { fieldMessage: err.field_message } : {}),
        })
      }
    } catch (err) {
      // Whole-chunk failure (network, 4xx, etc.) — record one error per
      // email in the chunk so the caller knows nothing landed for them.
      const message = err instanceof Error ? err.message : String(err)
      for (const m of chunk) {
        result.errors.push({ email: m.email, code: "request_failed", message })
      }
      existing = []
    }

    // Existing members: tags only, through each tag's static segment. Their status is never sent.
    if (existing.length) {
      const failed = new Map<string, { code: string; message: string }>()
      const waiting = new Set<string>()
      for (const tag of cleanTags) {
        try {
          const segmentId = await tagSegmentId(audienceId, tag)
          const data = await makeMailchimpRequest<{ errors?: Array<{ email_addresses?: string[]; error?: string }> }>(
            `/lists/${audienceId}/segments/${segmentId}`,
            { method: "POST", body: { members_to_add: existing }, expected: isNotSubscribedAnswer },
          )
          for (const e of data.errors ?? []) {
            if (isAlreadyInSegmentRefusal(e.error)) continue // the tag is already on
            for (const email of e.email_addresses ?? []) {
              const k = email.trim().toLowerCase()
              if (!failed.has(k)) failed.set(k, { code: "tag_not_applied", message: e.error || "Tag not applied" })
            }
          }
        } catch (err) {
          const { status: answered, body: answer } = err as Partial<MailchimpRequestError>
          if (isNotSubscribedAnswer(answered, answer)) {
            for (const email of existing) waiting.add(email)
            continue
          }
          const message = err instanceof Error ? err.message : String(err)
          for (const email of existing) failed.set(email, { code: "request_failed", message })
        }
      }
      for (const email of existing) {
        const f = failed.get(email)
        if (f) result.errors.push({ email, code: f.code, message: f.message })
        else if (waiting.has(email)) result.notSubscribed++
        else result.updatedMembers++
      }
    }
  }

  return result
}

/**
 * Build an email→audiences lookup across every configured Mailchimp audience.
 *
 * Used by the Submissions page to render an "✉ Subscribed to N audiences"
 * pill on form rows. Pre-fetches up to 1000 members per audience (Mailchimp's
 * default page size); for typical 434 audience sizes this is one round-trip
 * per audience and the response is small.
 *
 * Status filter: only `subscribed` and `pending` members are included —
 * unsubscribed/cleaned members are technically still in Mailchimp but
 * shouldn't surface as "active subscribers" in the UI.
 */
export async function getMailchimpSubscriberMap(): Promise<MailchimpSubscriberMapResponse> {
  const byEmail: Record<string, MailchimpSubscriberMapEntry> = {}
  const audiences: MailchimpSubscriberMapResponse["audiences"] = []
  const failedAudiences: string[] = []

  for (const config of MAILCHIMP_PROPERTIES_CONFIG) {
    const audienceId = process.env[config.key]
    if (!audienceId) continue

    try {
      const listData = await makeMailchimpRequest<MailchimpList>(`/lists/${audienceId}`)
      const audienceName = listData.name || config.name

      // Pull subscribed + pending members. Mailchimp's max count per page is 1000.
      // For audiences > 1000, this would need pagination; we'll add it when any
      // 434 audience grows past that threshold (currently they're well under).
      interface RawMember {
        email_address: string
        status: string
        tags?: Array<{ id: number; name: string }>
      }
      interface MembersResponse {
        members: RawMember[]
        total_items: number
      }
      // Pull all-status members (subscribed + pending + unsubscribed + cleaned)
      // so the Submissions permission ribbon can break down "can email today"
      // vs "pending" vs "cannot email" without an extra round-trip.
      const data = await makeMailchimpRequest<MembersResponse>(
        `/lists/${audienceId}/members?count=1000&fields=members.email_address,members.status,members.tags,total_items`,
      )

      let counted = 0
      for (const member of data.members ?? []) {
        const email = (member.email_address || "").toLowerCase().trim()
        if (!email) continue
        counted++
        const membership: MailchimpSubscriberAudienceMembership = {
          audienceId,
          audienceName,
          tags: (member.tags ?? []).map((t) => t.name).filter(Boolean),
          status: member.status,
        }
        if (byEmail[email]) {
          byEmail[email].memberships.push(membership)
        } else {
          byEmail[email] = { email, memberships: [membership] }
        }
      }

      audiences.push({ id: audienceId, name: audienceName, count: counted })
      // One page only: an audience with more members than the page held was not read in full.
      if (typeof data.total_items === "number" && data.total_items > (data.members ?? []).length) {
        failedAudiences.push(audienceId)
        console.warn(`[Mailchimp] subscriber-map: audience ${config.id} has ${data.total_items} members; one page read`)
      }
    } catch (err) {
      const status = (err as { status?: number }).status
      // 404 means the env var points to a deleted audience — tolerate silently
      // so a stale config doesn't spam the log on every page load. Real errors
      // (auth, rate limit, network) still surface as warnings.
      if (status !== 404) {
        failedAudiences.push(audienceId)
        console.warn(
          `[Mailchimp] subscriber-map: failed to load audience ${config.id}:`,
          err instanceof Error ? err.message : err,
        )
      }
      // Skip the failing audience but keep going with the others — partial
      // map is better than no map.
    }
  }

  return {
    byEmail,
    totalSubscribers: Object.keys(byEmail).length,
    audiences,
    generatedAt: new Date().toISOString(),
    failedAudiences,
  }
}

// =====================================================================
// Per-member helpers — lookup, activity, tag toggle.
// Powers the Mailchimp panel inside the lead/client drawer.
// =====================================================================

import { createHash } from "node:crypto"

export interface MailchimpMemberAudienceProfile {
  audienceId: string
  audienceName: string
  status: "subscribed" | "unsubscribed" | "cleaned" | "pending" | "transactional" | "archived" | string
  tags: Array<{ id: number; name: string }>
  rating?: number
  timestampSignup?: string
  timestampOpt?: string
  lastChanged?: string
  emailClient?: string
  language?: string
  source?: string
  mergeFields?: Record<string, string | number | null>
}

export interface MailchimpMemberActivityEvent {
  audienceId: string
  audienceName: string
  action: string
  timestamp: string
  campaignId?: string
  campaignTitle?: string
  url?: string
}

export interface MailchimpMemberLookupResponse {
  email: string
  found: boolean
  audiences: MailchimpMemberAudienceProfile[]
  activity: MailchimpMemberActivityEvent[]
  generatedAt: string
  /** True when any configured audience's member read failed with something other than "not a member" (404). */
  lookupFailed?: boolean
}

function subscriberHash(email: string): string {
  return createHash("md5").update(email.trim().toLowerCase()).digest("hex")
}

interface RawMemberResponse {
  id: string
  email_address: string
  status: string
  member_rating?: number
  timestamp_signup?: string
  timestamp_opt?: string
  last_changed?: string
  email_client?: string
  language?: string
  source?: string
  tags?: Array<{ id: number; name: string }>
  merge_fields?: Record<string, string | number | null>
}

interface RawActivityResponse {
  activity?: Array<{
    action: string
    timestamp: string
    type?: string
    url?: string
    ip?: string
    campaign_id?: string
    title?: string
  }>
}

/**
 * Per-email lookup across every configured audience. Returns subscription
 * profile + a flattened, time-sorted activity feed (last 50 events per
 * audience, capped to 50 in the merged feed). Designed for the lead/client
 * drawer Mailchimp panel — the operator gets a quick read of "is this
 * person subscribed, what tags do they carry, what did they last open."
 */
export async function getMailchimpMemberProfile(email: string): Promise<MailchimpMemberLookupResponse> {
  const normalized = email.trim().toLowerCase()
  const hash = subscriberHash(normalized)

  const audiences: MailchimpMemberAudienceProfile[] = []
  const activity: MailchimpMemberActivityEvent[] = []
  let lookupFailed = false

  for (const config of MAILCHIMP_PROPERTIES_CONFIG) {
    const audienceId = process.env[config.key]
    if (!audienceId) continue

    let audienceName = config.name
    try {
      const listData = await makeMailchimpRequest<MailchimpList>(`/lists/${audienceId}`)
      audienceName = listData.name || config.name
    } catch {
      // tolerate — fall back to env-config name
    }

    // Member fetch — 404 means the email isn't in this audience, which is fine.
    let member: RawMemberResponse | null = null
    try {
      member = await makeMailchimpRequest<RawMemberResponse>(
        `/lists/${audienceId}/members/${hash}?fields=id,email_address,status,member_rating,timestamp_signup,timestamp_opt,last_changed,email_client,language,source,tags,merge_fields`,
      )
    } catch (err) {
      const status = (err as { status?: number }).status
      if (status !== 404) {
        lookupFailed = true
        console.warn(`[Mailchimp] member fetch failed for ${audienceId}:`, err)
      }
    }

    if (!member) continue

    audiences.push({
      audienceId,
      audienceName,
      status: member.status,
      tags: member.tags ?? [],
      rating: member.member_rating,
      timestampSignup: member.timestamp_signup,
      timestampOpt: member.timestamp_opt,
      lastChanged: member.last_changed,
      emailClient: member.email_client,
      language: member.language,
      source: member.source,
      mergeFields: member.merge_fields,
    })

    // Activity fetch — best-effort. Members who only just joined will have empty activity.
    try {
      const act = await makeMailchimpRequest<RawActivityResponse>(
        `/lists/${audienceId}/members/${hash}/activity-feed?count=50`,
      )
      for (const ev of act.activity ?? []) {
        if (!ev?.action || !ev?.timestamp) continue
        activity.push({
          audienceId,
          audienceName,
          action: ev.action,
          timestamp: ev.timestamp,
          campaignId: ev.campaign_id,
          campaignTitle: ev.title,
          url: ev.url,
        })
      }
    } catch (err) {
      const status = (err as { status?: number }).status
      if (status !== 404) {
        console.warn(`[Mailchimp] activity fetch failed for ${audienceId}:`, err)
      }
    }
  }

  // Newest first, cap at 50 across all audiences.
  activity.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1))

  return {
    email: normalized,
    found: audiences.length > 0,
    audiences,
    activity: activity.slice(0, 50),
    generatedAt: new Date().toISOString(),
    ...(lookupFailed ? { lookupFailed } : {}),
  }
}

/**
 * Toggle a single tag on a member. `state: "active"` adds the tag, "inactive"
 * removes it. The Mailchimp endpoint accepts a batch but we keep this scoped
 * to one audience + one tag for tighter UI feedback.
 */
export async function toggleMailchimpMemberTag(args: {
  audienceId: string
  email: string
  tagName: string
  state: "active" | "inactive"
}): Promise<void> {
  const hash = subscriberHash(args.email)
  await makeMailchimpRequest(`/lists/${args.audienceId}/members/${hash}/tags`, {
    method: "POST",
    body: { tags: [{ name: args.tagName, status: args.state }] },
  })
}

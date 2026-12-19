import { walkArea } from "./support/walk"

// A brand's page takes a brand id from the Brands list. A role the list refuses gets a stand-in id: the page's gate
// refuses that role before it reads anything. Editing, publishing and restoring a profile, and sharing, are blocked.
walkArea("brands", {
  params: {
    id: async (api) => {
      const answer = await api.call("GET", "/api/admin/brands")
      const brands = (answer.body as { brands?: { id?: string }[] } | null)?.brands
      return answer.status === 200 ? (brands?.find((b) => b.id)?.id ?? null) : "seed-walk-no-brand"
    },
  },
  probes: [{ path: "/api/admin/brands", allowed: ["super", "full", "crm"] }],
})

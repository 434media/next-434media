import { expectStatus, walkArea } from "./support/walk"

// The CRM-only and intern accounts edit their own leads and may not take over another's (ADM-5). Outreach, sequences,
// research and drafts are blocked, and so is creating a lead (a new lead sends a GA4 event), promotion included: the
// seed holds an already promoted member and its lead instead.
walkArea("leads", {
  steps: [
    {
      name: "add a note to my lead (seed-walk-lead-crm)",
      roles: ["crm"],
      run: async (api) => expectStatus(await api.call("PATCH", "/api/admin/leads/seed-walk-lead-crm", { notes: "Walkthrough check" }), 200),
    },
    {
      name: "add a note to my lead (seed-walk-lead-intern)",
      roles: ["intern"],
      run: async (api) => expectStatus(await api.call("PATCH", "/api/admin/leads/seed-walk-lead-intern", { notes: "Walkthrough check" }), 200),
    },
    {
      name: "take over someone else's lead (seed-walk-lead-intern)",
      roles: ["crm"],
      run: async (api) =>
        expectStatus(await api.call("PATCH", "/api/admin/leads/seed-walk-lead-intern", { assigned_to: "Walkthrough CRM Only" }), 403),
    },
  ],
})

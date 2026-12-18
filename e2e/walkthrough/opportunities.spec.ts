import { expectStatus, walkArea } from "./support/walk"

// The CRM-only account moves its deal along the stages and may not change its pitch value (ADM-5). No deal is moved to
// closed_won: that sends an event to Google Analytics (lib/opportunity-won.ts). The seed puts the deal back each run.
walkArea("opportunities", {
  steps: [
    {
      name: "move my deal to proposal (seed-walk-opp-discovery)",
      roles: ["crm"],
      run: async (api) => expectStatus(await api.call("PUT", "/api/admin/crm/clients", { id: "seed-walk-opp-discovery", disposition: "proposal" }), 200),
    },
    {
      name: "change my deal's pitch value",
      roles: ["crm"],
      run: async (api) => expectStatus(await api.call("PUT", "/api/admin/crm/clients", { id: "seed-walk-opp-discovery", pitch_value: 99999 }), 403),
    },
  ],
})

import { expectStatus, walkArea } from "./support/walk"

// The CRM-only account moves the deal assigned to it along the stages. The seeded deal has no creator on record, so being
// assigned to it neither shows nor lets the account change what the deal is worth (TSK-179): a save that carries an amount
// goes through without it. No deal is moved to closed_won: that sends an event to Google
// Analytics (lib/opportunity-won.ts). The seed puts the deal back each run.
walkArea("opportunities", {
  steps: [
    {
      name: "move my deal to proposal (seed-walk-opp-discovery)",
      roles: ["crm"],
      run: async (api) => expectStatus(await api.call("PUT", "/api/admin/crm/clients", { id: "seed-walk-opp-discovery", disposition: "proposal" }), 200),
    },
    {
      name: "save a deal I did not create with an amount in it: saved without the amount, and none comes back",
      roles: ["crm"],
      run: async (api) => {
        // canon: invented figure
        const saved = await api.call("PUT", "/api/admin/crm/clients", { id: "seed-walk-opp-discovery", pitch_value: 99999 })
        return expectStatus(saved, 200) ?? (JSON.stringify(saved.body).includes("pitch_value") ? "the answer carries the deal's amount" : null)
      },
    },
  ],
})

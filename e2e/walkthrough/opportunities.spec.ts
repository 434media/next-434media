import { expectStatus, walkArea } from "./support/walk"

// A deal shows to the founder, whoever created it and whoever it is assigned to, by sign-in address (TSK-179). The seed
// assigns one deal to the CRM-only account and none to the others, and no account here is the founder. So that account
// moves its deal, changes its amount and may not hand it on, and a deal that is not its own is not found. No deal is moved
// to closed_won: that sends an event to Google Analytics (lib/opportunity-won.ts). The seed puts the deal back each run.
const MINE = "seed-walk-opp-discovery"
const SOMEONE_ELSES = "seed-walk-opp-proposal"
const CLIENTS = "/api/admin/crm/clients"

walkArea("opportunities", {
  steps: [
    {
      name: `move my deal to proposal (${MINE})`,
      roles: ["crm"],
      run: async (api) => expectStatus(await api.call("PUT", CLIENTS, { id: MINE, disposition: "proposal" }), 200),
    },
    {
      name: "change the amount of a deal assigned to me",
      roles: ["crm"],
      // canon: invented figure
      run: async (api) => expectStatus(await api.call("PUT", CLIENTS, { id: MINE, pitch_value: 12500 }), 200),
    },
    {
      name: "hand on a deal I did not create: refused",
      roles: ["crm"],
      run: async (api) => expectStatus(await api.call("PUT", CLIENTS, { id: MINE, assigned_to: "Walkthrough Intern" }), 403),
    },
    {
      name: "save a deal that is not mine: not found",
      roles: ["super", "full", "crm", "intern"],
      run: async (api) => expectStatus(await api.call("PUT", CLIENTS, { id: SOMEONE_ELSES, disposition: "proposal" }), 404),
    },
    {
      name: "the list holds my deals and nobody else's",
      roles: ["super", "full", "crm", "intern"],
      run: async (api) => {
        const list = await api.call("GET", `${CLIENTS}?fresh=1`)
        const raw = JSON.stringify(list.body)
        const mine = raw.includes(MINE)
        return expectStatus(list, 200) ?? (raw.includes(SOMEONE_ELSES) ? "a deal that is not theirs is in the list" : mine !== (api.key === "crm") ? `their own deal is ${mine ? "in" : "missing from"} the list` : null)
      },
    },
  ],
})

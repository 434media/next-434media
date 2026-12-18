import { WALK_MEMBER_TO_PROMOTE } from "../../lib/staging/walkthrough-seed"
import { expectStatus, walkArea } from "./support/walk"

// The CRM-only and intern accounts edit their own leads and may not take over another's (ADM-5). The full admin
// promotes a seeded partner-list member to a lead. Outreach, sequences, research and drafts are blocked.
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
    {
      name: `promote a partner-list member (${WALK_MEMBER_TO_PROMOTE})`,
      roles: ["full"],
      run: async (api) => {
        const answer = await api.call("POST", "/api/admin/leads/promote-from-audience", {
          collection: "partner_list_members",
          ids: [WALK_MEMBER_TO_PROMOTE],
        })
        const problem = expectStatus(answer, 200)
        if (problem) return problem
        const outcomes = (answer.body as { outcomes?: { id: string; status: string }[] } | null)?.outcomes
        const mine = outcomes?.find((o) => o.id === WALK_MEMBER_TO_PROMOTE)
        return mine && !["created", "linked", "already-promoted"].includes(mine.status) ? `the member came back ${mine.status}` : null
      },
    },
  ],
})

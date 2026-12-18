import { expectStatus, walkArea } from "./support/walk"

// The intern starts work on its own cohort task. The task is not a starred deliverable and does not move to completed,
// so no "deliverable shipped" email goes out (lib/cohort-notification.ts).
walkArea("cohorts", {
  params: { id: "seed-walk-cohort" },
  steps: [
    {
      name: "start my cohort task (seed-walk-cohort-task)",
      roles: ["intern"],
      run: async (api) => expectStatus(await api.call("PATCH", "/api/admin/crm/cohort-tasks", { id: "seed-walk-cohort-task", status: "in_progress" }), 200),
    },
  ],
})

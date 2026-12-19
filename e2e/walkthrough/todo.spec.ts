import { expectStatus, SIGNED_IN, walkArea, type Step } from "./support/walk"

// Each account comments on its own seeded task (lib/staging/walkthrough-seed.ts), and the CRM-only and intern accounts
// try to delete the full admin's, which ADM-5 refuses. A comment sends nothing. The review queue is the founder's: every
// account is refused it.
const comment = (key: (typeof SIGNED_IN)[number]): Step => ({
  name: `comment on seed-walk-task-${key}`,
  roles: [key],
  run: async (api) =>
    expectStatus(
      await api.call("PUT", "/api/admin/crm/tasks", {
        id: `seed-walk-task-${key}`,
        comment: { add: { content: `Walkthrough check ${new Date().toISOString()}`, mentions: [] } },
      }),
      200,
    ),
})

walkArea("todo", {
  probes: [{ path: "/api/admin/review", allowed: [] }],
  steps: [
    ...SIGNED_IN.map(comment),
    {
      name: "delete someone else's task (seed-walk-task-full)",
      roles: ["crm", "intern"],
      run: async (api) => expectStatus(await api.call("DELETE", "/api/admin/crm/tasks?id=seed-walk-task-full"), 403),
    },
  ],
})

import { walkArea } from "./support/walk"

// Approve, publish and the content pipeline are blocked. The probes check that brand profiles and the pipeline's jobs
// answer only a super admin.
walkArea("calendar", {
  probes: [
    { path: "/api/admin/brand-profiles", allowed: ["super"] },
    { path: "/api/admin/content-pipeline/jobs", allowed: ["super"] },
  ],
})

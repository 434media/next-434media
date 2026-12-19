import { walkArea } from "./support/walk"

// Cleanup is the founder's: every account is refused, the page and its API alike. Writes to people are blocked.
walkArea("people", { probes: [{ path: "/api/admin/core/cleanup", allowed: [] }] })

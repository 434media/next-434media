import { walkArea } from "./support/walk"

// The founder's page: every walkthrough account is refused, the page and its API alike.
walkArea("agents", { probes: [{ path: "/api/admin/agent/controls", allowed: [] }] })

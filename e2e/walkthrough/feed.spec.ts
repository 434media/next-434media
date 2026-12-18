import { walkArea } from "./support/walk"

// Publishing to the public Feed is blocked; the preview page only reads the seeded draft.
walkArea("feed", { params: { id: "seed-walk-feed-draft" } })

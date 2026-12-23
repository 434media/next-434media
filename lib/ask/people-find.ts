/**
 * The people search an assistant gets, pure (lib/ask/server.ts find reads the view; this decides what is returned). The
 * Ask panel and the 434 connector share it, and both are agents: a contact the founder marked personal is never returned
 * to one, even when it asks for him (`agentMayUse` in lib/core-model/visibility.ts; TSK-167). He looks a personal contact
 * up himself on /admin/people.
 */
import type { Person } from "../../types/core-model"
import { agentMayUse, type VisibilityViewer } from "../core-model/visibility"

/** The fields a found person is returned with. */
export interface FoundPerson {
  id: string
  name: string
  title?: string
  email?: string
  stage?: string
  stored: boolean
}

type SearchedPerson = Pick<Person, "id" | "name" | "title" | "emails" | "lifecycle_stage" | "read_only" | "relationship" | "visibility">

const has = (q: string, ...fields: unknown[]) => fields.some((f) => typeof f === "string" && f.toLowerCase().includes(q))

/** The people whose name, title or email holds `query`, as an agent acting for this viewer may read them, at most `limit`. */
export function peopleMatching(people: readonly SearchedPerson[], query: string, viewer: VisibilityViewer, limit: number): FoundPerson[] {
  const q = query.trim().toLowerCase()
  return people
    .filter((p) => agentMayUse(p, "read", viewer) && has(q, p.name, p.title, ...p.emails))
    .slice(0, limit)
    .map((p) => ({ id: p.id, name: p.name, title: p.title, email: p.emails[0], stage: p.lifecycle_stage, stored: !p.read_only }))
}

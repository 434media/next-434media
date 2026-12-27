/**
 * The people and company searches an assistant gets, pure (lib/ask/server.ts find reads the view; this decides what is
 * returned). The Ask panel and the 434 connector share them, and both are agents: a contact the founder marked personal is
 * never returned to one, even when it asks for him (`agentMayUse` in lib/core-model/visibility.ts; TSK-167), nor is a
 * private company, which is known only through such a contact (`companyIsPrivate`; TSK-168). What is left out leaves no
 * trace: it takes no place in the list, and nothing says there was more. He looks both up himself on /admin/people.
 */
import type { Organization, Person } from "../../types/core-model"
import { agentMayUse, companyIsPrivate, type VisibilityViewer } from "../core-model/visibility"

/** The fields a found person is returned with. */
export interface FoundPerson {
  id: string
  name: string
  title?: string
  email?: string
  stage?: string
  stored: boolean
}

/** The fields a found company is returned with. */
export interface FoundCompany {
  id: string
  name: string
  domain?: string
  fit?: string
}

type SearchedCompany = Pick<Organization, "id" | "name" | "domain" | "industry" | "icp_grade" | "visibility">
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

/** The companies whose name, website or industry holds `query`, as an agent acting for this viewer may read them, at most `limit`. */
export function companiesMatching(organizations: readonly SearchedCompany[], query: string, viewer: VisibilityViewer, limit: number): FoundCompany[] {
  const q = query.trim().toLowerCase()
  return organizations
    .filter((o) => !companyIsPrivate(o) && agentMayUse(o, "read", viewer) && has(q, o.name, o.domain, o.industry))
    .slice(0, limit)
    .map((o) => ({ id: o.id, name: o.name, domain: o.domain, fit: o.icp_grade }))
}

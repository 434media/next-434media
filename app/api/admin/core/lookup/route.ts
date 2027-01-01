import { type NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth"
import { getLookupView } from "@/lib/core-model/read"
import { normalizeArchivedMark } from "@/lib/core-model/lookup-mark"
import { viewerOf } from "@/lib/core-model/route-helpers"
import type { LookupMark, Organization, Person } from "@/types/core-model"

export const runtime = "nodejs"

const LIMIT = 100
const digits = (s: string) => s.replace(/\D/g, "")

/**
 * The phone's company field and notes, which the founder uses as notes (TSK-117): searchable, shown as the phone note. Only
 * records from before his rule of 2026-12-28 hold any; the Lookup keeps theirs, and nothing new brings one over.
 */
function phoneNote(p: Person): string {
  const book = p.address_book
  if (!book) return ""
  return [...(book.organizations ?? []).map((o) => o.name ?? ""), book.notes ?? ""].filter((s) => s.trim()).join(" · ")
}

const markOf = (r: { archived?: unknown }): Pick<LookupMark, "at" | "reason" | "via"> | null => {
  const m = normalizeArchivedMark(r.archived)
  return m ? { at: m.at, reason: m.reason, via: m.via } : null
}

const newestFirst = (a: { lookup: { at: string } | null }, b: { lookup: { at: string } | null }) =>
  (b.lookup?.at ?? "").localeCompare(a.lookup?.at ?? "")

// GET /api/admin/core/lookup?q= — the Lookup (TSK-117; 434-context `04 Build/434_Core_Data_Model_Spec.md`, "The
// Lookup"): the people and organizations moved out of the CRM, under the same visibility rules (personal entries are
// the founder's alone). Searched by name, email, phone or the phone's note; at most 100 of each, newest move first,
// with the totals. Read only: restore is POST /api/admin/core/lookup/restore. Never a source for outreach or lists.
export async function GET(request: NextRequest) {
  const auth = await requireAdmin()
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    const view = await getLookupView(await viewerOf(auth.session))
    const q = (new URL(request.url).searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 200)
    const qDigits = digits(q)
    const people = view.people.filter((p) => !p.read_only)
    const organizations = view.organizations.filter((o) => !o.read_only)
    const personMatches = (p: Person) => {
      if (!q) return true
      const hay = [p.name, ...p.emails, phoneNote(p)].join(" ").toLowerCase()
      if (hay.includes(q)) return true
      return qDigits.length >= 4 && p.phones.some((ph) => digits(ph).includes(qDigits))
    }
    const orgMatches = (o: Organization) => !q || `${o.name} ${o.domain ?? ""}`.toLowerCase().includes(q)
    const peopleRows = people
      .filter(personMatches)
      .map((p) => ({
        id: p.id,
        name: p.name,
        emails: p.emails,
        phones: p.phones,
        relationship: p.relationship,
        phone_note: phoneNote(p) || undefined,
        lookup: markOf(p),
      }))
      .sort(newestFirst)
    const orgRows = organizations
      .filter(orgMatches)
      .map((o) => ({ id: o.id, name: o.name, domain: o.domain, lookup: markOf(o) }))
      .sort(newestFirst)
    return NextResponse.json({
      success: true,
      data: {
        people: peopleRows.slice(0, LIMIT),
        organizations: orgRows.slice(0, LIMIT),
        matched: { people: peopleRows.length, organizations: orgRows.length },
        total: { people: people.length, organizations: organizations.length },
      },
    })
  } catch (error) {
    console.error("[GET /api/admin/core/lookup]", error)
    return NextResponse.json({ error: "Failed to load the Removed list" }, { status: 500 })
  }
}

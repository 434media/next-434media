// The rows of the Clients list. Pure, so it is tested (lib/__tests__/client-rows.test.ts).
//
// Opportunity records carry their company's name, so a company with opportunities would otherwise show once per
// opportunity: those collapse into one row per company (and department), preferring the client record. Two client
// records are two rows even when they share a name. Collapsing them hid the second record, so an edit made from the
// one visible row could not be told apart from the other record (2026-11-14: two client records named for one
// foundation, one of them a contact at another company).

// The new-deal form's company list (companyChoices) prefers the client record in the same way.

export interface ClientRowInput {
  id: string
  company_name?: string
  name?: string
  department?: string
  is_opportunity?: boolean
}

export function clientRows<T extends ClientRowInput>(clients: T[]): T[] {
  const rows: T[] = []
  /** Company/department key → index of the row an opportunity-only company is shown on. */
  const byKey = new Map<string, number>()
  const keyOf = (c: T) => {
    const company = (c.company_name || c.name || "").toLowerCase().trim()
    const dept = (c.department || "").toLowerCase().trim()
    return company ? (dept ? `${company}|${dept}` : company) : ""
  }
  // Client records first: each is its own row.
  for (const c of clients) {
    if (c.is_opportunity || !keyOf(c)) continue
    if (!byKey.has(keyOf(c))) byKey.set(keyOf(c), rows.length)
    rows.push(c)
  }
  // An opportunity shows only when its company has no row yet (an opportunity-only company), once per company.
  for (const c of clients) {
    if (!c.is_opportunity || !keyOf(c) || byKey.has(keyOf(c))) continue
    byKey.set(keyOf(c), rows.length)
    rows.push(c)
  }
  return rows
}

/**
 * The companies the new-deal form offers, one per name. A company stands for its client record when it has one, so the
 * new deal is linked to that; one the CRM knows only from its deals stands for a deal, which nothing is linked to
 * (app/api/admin/crm/clients/route.ts refuses it).
 */
export function companyChoices<T extends ClientRowInput>(clients: T[]): { id: string; name: string }[] {
  const byName = new Map<string, { id: string; name: string }>()
  for (const c of [...clients.filter((x) => !x.is_opportunity), ...clients.filter((x) => x.is_opportunity)]) {
    const name = (c.company_name || c.name || "").trim()
    if (name && !byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), { id: c.id, name })
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

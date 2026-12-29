// The client rows a list shows (TSK-117): every row but the ones moved to the Lookup (./old-records.ts,
// clientRowsInLookup). For the lists that read `crm_clients` directly: the Clients tab and its pickers, the follow-up list
// and the connector's due follow-ups. If the Lookup cannot be read, every row shows: a list never loses a client to a failed read.

import { listOrganizations } from "@/lib/firestore-organizations"
import { listPeople } from "@/lib/firestore-people"
import type { ClientRecord } from "@/types/crm-types"
import { clientRowsInLookup } from "./old-records"

export async function withoutLookupRows(clients: ClientRecord[]): Promise<ClientRecord[]> {
  try {
    const [people, organizations] = await Promise.all([listPeople(), listOrganizations()])
    const hidden = clientRowsInLookup(clients, people, organizations)
    return hidden.size ? clients.filter((c) => !hidden.has(c.id)) : clients
  } catch (err) {
    console.error("[core-model/client-rows] the Lookup could not be read; every client row shows:", err)
    return clients
  }
}

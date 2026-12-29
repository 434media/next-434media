"use client"

import { useState, type Dispatch, type SetStateAction } from "react"
import type {
  Client,
  Task,
  Brand,
  Disposition,
  DOC,
  Toast as ToastType,
} from "../components/crm/types"

/** The server's reason for a refused delete (a client still referenced, M13), or the fallback. */
async function deleteErrorMessage(response: Response, fallback: string): Promise<string> {
  const data = (await response.json().catch(() => null)) as { error?: unknown } | null
  return typeof data?.error === "string" && data.error ? data.error : fallback
}

// Contact form shape (shared by client and opportunity forms)
export interface ContactFormEntry {
  id: string
  first_name: string
  last_name: string
  email: string
  phone: string
  role: string
  is_primary: boolean
  address: string
  city: string
  state: string
  zipcode: string
  date_of_birth: string
}

export interface ClientFormData {
  company_name: string
  department: string
  contacts: ContactFormEntry[]
  status: string
  next_followup_date: string
  notes: string
  source: string
  is_opportunity: boolean
  opportunity_id: string
  assigned_to: string
}

export interface OpportunityFormData {
  company_name: string
  existing_company_id: string | null
  linked_company_id: string | null
  contacts: ContactFormEntry[]
  title: string
  status: string
  brand: Brand | ""
  pitch_value: string
  next_followup_date: string
  assigned_to: string
  notes: string
  source: string
  is_opportunity: boolean
  disposition: Disposition | ""
  doc: DOC | ""
  web_links: string[]
  docs: string[]
  client_id?: string | null  // FK to the parent client row (for the Customer 360 jump)
  client_picked?: boolean  // When editing: the person chose another client, so the save says which
}

export const EMPTY_CLIENT_FORM: ClientFormData = {
  company_name: "",
  department: "",
  contacts: [],
  status: "prospect",
  next_followup_date: "",
  notes: "",
  source: "",
  is_opportunity: false,
  opportunity_id: "",
  assigned_to: "",
}

export const EMPTY_OPPORTUNITY_FORM: OpportunityFormData = {
  company_name: "",
  existing_company_id: null,
  linked_company_id: null,
  contacts: [],
  title: "",
  status: "prospect",
  brand: "",
  pitch_value: "",
  next_followup_date: "",
  assigned_to: "",
  notes: "",
  source: "",
  is_opportunity: true,
  disposition: "discovery",
  doc: "",
  web_links: [],
  docs: [],
}

// Helper to convert a Client's contacts to the form entry format
function clientContactsToForm(client: Client): ContactFormEntry[] {
  const contacts: ContactFormEntry[] = []

  if (client.contacts && client.contacts.length > 0) {
    client.contacts.forEach(c => {
      contacts.push({
        id: c.id || `contact_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        first_name: c.first_name || "",
        last_name: c.last_name || "",
        email: c.email || "",
        phone: c.phone || "",
        role: c.role || "",
        is_primary: c.is_primary || false,
        address: c.address || "",
        city: c.city || "",
        state: c.state || "",
        zipcode: c.zipcode || "",
        date_of_birth: c.date_of_birth || "",
      })
    })
  } else if (client.name || client.email || client.phone) {
    const nameParts = (client.name || "").trim().split(/\s+/)
    contacts.push({
      id: `contact_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      first_name: nameParts[0] || "",
      last_name: nameParts.slice(1).join(" ") || "",
      email: client.email || "",
      phone: client.phone || "",
      role: "",
      is_primary: true,
      address: "",
      city: "",
      state: "",
      zipcode: "",
      date_of_birth: "",
    })
  }

  return contacts
}

// The API's own error text when it sent one, else the HTTP status.
async function saveErrorMessage(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null
  return typeof body?.error === "string" && body.error ? body.error : `the server answered ${response.status}`
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "network error"
}

interface UseClientHandlersProps {
  clients: Client[]
  setClients: Dispatch<SetStateAction<Client[]>>
  setToast: Dispatch<SetStateAction<ToastType | null>>
  loadClients: (options?: { fresh?: boolean }) => Promise<void>
  loadDashboard: () => Promise<void>
  // Called the moment a drawer's save succeeds, before the list reloads, so the
  // page can drop its ?open= / ?openOpportunity= deep link and the reload
  // cannot reopen the drawer it just closed.
  onClientSaved?: () => void
  onOpportunitySaved?: () => void
  // Client form state
  editingClient: Client | null
  setEditingClient: Dispatch<SetStateAction<Client | null>>
  clientForm: ClientFormData
  setClientForm: Dispatch<SetStateAction<ClientFormData>>
  setShowClientForm: Dispatch<SetStateAction<boolean>>
  // Opportunity form state
  opportunityForm: OpportunityFormData
  setOpportunityForm: Dispatch<SetStateAction<OpportunityFormData>>
  isEditingOpportunity: boolean
  setIsEditingOpportunity: Dispatch<SetStateAction<boolean>>
  setShowOpportunityForm: Dispatch<SetStateAction<boolean>>
  // Linked panel
  setCurrentOpportunityForLinked: Dispatch<SetStateAction<Client | null>>
  setLinkedTasks: Dispatch<SetStateAction<Task[]>>
  setLinkedClientForPanel: Dispatch<SetStateAction<Client | null>>
  setShowLinkedTasksPanel: Dispatch<SetStateAction<boolean>>
}

export function useClientHandlers({
  clients,
  setClients,
  setToast,
  loadClients,
  loadDashboard,
  editingClient,
  setEditingClient,
  clientForm,
  setClientForm,
  setShowClientForm,
  opportunityForm,
  setOpportunityForm,
  isEditingOpportunity,
  setIsEditingOpportunity,
  setShowOpportunityForm,
  setCurrentOpportunityForLinked,
  setLinkedTasks,
  setLinkedClientForPanel,
  setShowLinkedTasksPanel,
  onClientSaved,
  onOpportunitySaved,
}: UseClientHandlersProps) {
  const [isSaving, setIsSaving] = useState(false)
  const [isSavingOpportunity, setIsSavingOpportunity] = useState(false)

  // Save client
  const handleSaveClient = async (): Promise<boolean> => {
    if (!clientForm.company_name.trim()) {
      setToast({ message: "Client name is required", type: "error" })
      return false
    }

    setIsSaving(true)
    try {
      const primaryContact = clientForm.contacts.find(c => c.is_primary) || clientForm.contacts[0]
      const primaryFullName = primaryContact ? [primaryContact.first_name, primaryContact.last_name].filter(Boolean).join(" ") : ""

      const clientData = {
        name: primaryFullName || clientForm.company_name,
        company_name: clientForm.company_name,
        email: primaryContact?.email || "",
        phone: primaryContact?.phone || "",
        contacts: clientForm.contacts.map(c => ({
          id: c.id, first_name: c.first_name, last_name: c.last_name,
          email: c.email, phone: c.phone, role: c.role, is_primary: c.is_primary,
          address: c.address || "", city: c.city || "", state: c.state || "",
          zipcode: c.zipcode || "", date_of_birth: c.date_of_birth || "",
        })),
        status: clientForm.status,
        next_followup_date: editingClient
          ? (clientForm.next_followup_date || null)
          : (clientForm.next_followup_date || undefined),
        notes: clientForm.notes,
        source: clientForm.source || undefined,
        is_opportunity: clientForm.is_opportunity,
        opportunity_id: clientForm.opportunity_id || undefined,
        assigned_to: clientForm.assigned_to || undefined,
      }

      const method = editingClient ? "PUT" : "POST"
      const body = editingClient ? { ...clientData, id: editingClient.id } : clientData

      const response = await fetch("/api/admin/crm/clients", {
        method,
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error(await saveErrorMessage(response))

      onClientSaved?.()
      setToast({ message: `Contact ${editingClient ? "updated" : "created"} successfully`, type: "success" })
      setShowClientForm(false)
      setEditingClient(null)
      setClientForm(EMPTY_CLIENT_FORM)
      loadClients({ fresh: true })
      return true
    } catch (err) {
      // Keep the drawer open with the user's edits; say what failed.
      setToast({ message: `Contact not saved: ${errorText(err)}`, type: "error" })
      return false
    } finally {
      setIsSaving(false)
    }
  }

  // Save opportunity
  const handleSaveOpportunity = async (): Promise<boolean> => {
    if (!opportunityForm.company_name.trim()) {
      setToast({ message: "Client name is required", type: "error" })
      return false
    }
    if (!opportunityForm.brand) {
      setToast({ message: "Please select a platform", type: "error" })
      return false
    }

    if (opportunityForm.disposition === "closed_won" && opportunityForm.doc !== "100") {
      const confirmProceed = confirm(
        "Warning: This opportunity is being set to 'Closed Won' without 100% DOC.\n\n" +
        "Opportunities must have 100% DOC to count towards Remaining and Pacing.\n\n" +
        "Do you want to proceed anyway? (The opportunity will appear in the exceptions report)"
      )
      if (!confirmProceed) return false
    }

    setIsSavingOpportunity(true)
    try {
      const primaryContact = opportunityForm.contacts.find(c => c.is_primary) || opportunityForm.contacts[0]
      const primaryFullName = primaryContact ? [primaryContact.first_name, primaryContact.last_name].filter(Boolean).join(" ") : ""

      const opportunityData = {
        name: primaryFullName || opportunityForm.company_name,
        company_name: opportunityForm.company_name,
        title: opportunityForm.title || "",
        email: primaryContact?.email || "",
        phone: primaryContact?.phone || "",
        contacts: opportunityForm.contacts.map(c => ({
          id: c.id, first_name: c.first_name, last_name: c.last_name,
          email: c.email, phone: c.phone, role: c.role, is_primary: c.is_primary,
          address: c.address || "", city: c.city || "", state: c.state || "",
          zipcode: c.zipcode || "", date_of_birth: c.date_of_birth || "",
        })),
        status: opportunityForm.status,
        brand: opportunityForm.brand,
        pitch_value: opportunityForm.pitch_value ? parseFloat(opportunityForm.pitch_value) : undefined,
        next_followup_date: opportunityForm.next_followup_date || undefined,
        assigned_to: opportunityForm.assigned_to,
        notes: opportunityForm.notes,
        source: opportunityForm.source || undefined,
        is_opportunity: true,
        disposition: opportunityForm.disposition || "discovery",
        doc: opportunityForm.doc || "25",
        web_links: opportunityForm.web_links.filter(link => link.trim() !== ""),
        docs: opportunityForm.docs.filter(doc => doc.trim() !== ""),
      }

      const method = isEditingOpportunity && opportunityForm.existing_company_id ? "PUT" : "POST"
      const body = isEditingOpportunity && opportunityForm.existing_company_id
        ? {
            ...opportunityData,
            id: opportunityForm.existing_company_id,
            // Nothing about the client unless the person chose another: the deal keeps the name and the link it has.
            ...(opportunityForm.client_picked
              ? { client_id: opportunityForm.client_id || null }
              : clients.find(c => c.id === opportunityForm.existing_company_id)?.company_name ? { company_name: undefined } : {}),
          }
        : {
            ...opportunityData,
            // Persist the parent-client FK chosen via the company picker, so the
            // new opportunity surfaces under that client's pipeline / Customer 360.
            ...(opportunityForm.linked_company_id ? { client_id: opportunityForm.linked_company_id } : {}),
          }

      const response = await fetch("/api/admin/crm/clients", {
        method,
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error(await saveErrorMessage(response))
      // The record itself is saved: from here on, nothing may reopen the drawer
      // or report the save as failed.
      onOpportunitySaved?.()

      // Sync contacts to related clients with the same company name
      const companyNameLower = opportunityForm.company_name.trim().toLowerCase()
      const relatedClients = clients.filter(c => {
        const clientCompanyName = (c.company_name || c.name || "").trim().toLowerCase()
        return clientCompanyName === companyNameLower &&
          c.id !== opportunityForm.existing_company_id &&
          !c.is_opportunity
      })

      let syncFailures = 0
      for (const relatedClient of relatedClients) {
        const existingContacts = relatedClient.contacts || []
        const existingContactMap = new Map<string, typeof existingContacts[0]>()
        existingContacts.forEach(c => {
          if (c.email) existingContactMap.set(c.email.toLowerCase(), c)
          const fullName = [c.first_name, c.last_name].filter(Boolean).join(" ")
          if (fullName) existingContactMap.set(fullName.toLowerCase(), c)
        })

        const opportunityPrimaryContact = opportunityForm.contacts.find(c => c.is_primary)

        const mergedContacts = existingContacts.map(existingContact => {
          const existingFullName = [existingContact.first_name, existingContact.last_name].filter(Boolean).join(" ")
          const matchingOppContact = opportunityForm.contacts.find(oppC => {
            const oppFullName = [oppC.first_name, oppC.last_name].filter(Boolean).join(" ")
            const emailMatch = oppC.email && existingContact.email &&
              oppC.email.toLowerCase() === existingContact.email.toLowerCase()
            const nameMatch = oppFullName && existingFullName &&
              oppFullName.toLowerCase() === existingFullName.toLowerCase()
            return emailMatch || nameMatch
          })

          if (matchingOppContact) {
            return {
              ...existingContact,
              first_name: matchingOppContact.first_name || existingContact.first_name,
              last_name: matchingOppContact.last_name || existingContact.last_name,
              email: matchingOppContact.email || existingContact.email,
              phone: matchingOppContact.phone || existingContact.phone,
              role: matchingOppContact.role || existingContact.role,
              is_primary: matchingOppContact.is_primary,
              address: matchingOppContact.address || existingContact.address || "",
              city: matchingOppContact.city || existingContact.city || "",
              state: matchingOppContact.state || existingContact.state || "",
              zipcode: matchingOppContact.zipcode || existingContact.zipcode || "",
              date_of_birth: matchingOppContact.date_of_birth || existingContact.date_of_birth || "",
            }
          }
          if (opportunityPrimaryContact) {
            return { ...existingContact, is_primary: false }
          }
          return existingContact
        })

        const newContacts = opportunityForm.contacts.filter(oppC => {
          const emailLower = (oppC.email || "").toLowerCase()
          const oppFullName = [oppC.first_name, oppC.last_name].filter(Boolean).join(" ").toLowerCase()
          const emailExists = emailLower && existingContactMap.has(emailLower)
          const nameExists = oppFullName && existingContactMap.has(oppFullName)
          return !emailExists && !nameExists && (oppC.first_name || oppC.last_name || oppC.email)
        })

        const allContacts = [
          ...mergedContacts,
          ...newContacts.map(c => ({
            id: c.id, first_name: c.first_name, last_name: c.last_name,
            email: c.email, phone: c.phone, role: c.role, is_primary: c.is_primary,
            address: c.address || "", city: c.city || "", state: c.state || "",
            zipcode: c.zipcode || "", date_of_birth: c.date_of_birth || "",
          })),
        ]

        const pc = allContacts.find(c => c.is_primary) || allContacts[0]
        const updatePayload: Record<string, unknown> = { id: relatedClient.id, contacts: allContacts }
        if (pc) {
          const pfn = [pc.first_name, pc.last_name].filter(Boolean).join(" ")
          updatePayload.name = pfn || relatedClient.name
          updatePayload.email = pc.email || relatedClient.email
          updatePayload.phone = pc.phone || relatedClient.phone
        }
        if (opportunityForm.next_followup_date) {
          updatePayload.next_followup_date = opportunityForm.next_followup_date
        }

        try {
          const syncResponse = await fetch("/api/admin/crm/clients", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify(updatePayload),
          })
          if (!syncResponse.ok) syncFailures++
        } catch (syncErr) {
          syncFailures++
          console.error("Failed to sync to related client:", syncErr)
        }
      }

      const saved = isEditingOpportunity ? "Opportunity updated" : "Opportunity created"
      setToast(syncFailures > 0
        ? { message: `${saved}, but ${syncFailures} related contact record${syncFailures === 1 ? "" : "s"} did not update`, type: "error" }
        : { message: `${saved} successfully`, type: "success" })
      setShowOpportunityForm(false)
      setIsEditingOpportunity(false)
      setOpportunityForm(EMPTY_OPPORTUNITY_FORM)
      loadClients({ fresh: true })
      loadDashboard()
      return true
    } catch (err) {
      // Keep the drawer open with the user's edits; say what failed.
      setToast({ message: `Opportunity not saved: ${errorText(err)}`, type: "error" })
      return false
    } finally {
      setIsSavingOpportunity(false)
    }
  }

  // Delete client
  const handleDeleteClient = async (id: string) => {
    if (!confirm("Are you sure you want to delete this client?")) return

    try {
      const response = await fetch(`/api/admin/crm/clients?id=${id}`, { method: "DELETE", credentials: "include" })
      if (!response.ok) throw new Error(await deleteErrorMessage(response, "Failed to delete client"))
      setToast({ message: "Client deleted", type: "success" })
      loadClients()
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : "Failed to delete client", type: "error" })
    }
  }

  // Bulk-delete clients from the table multi-select. Parallel, partial-failure
  // tolerant, reports how many actually went.
  const handleBulkDeleteClients = async (ids: string[]) => {
    if (ids.length === 0) return
    if (!confirm(`Delete ${ids.length} client${ids.length === 1 ? "" : "s"}? This cannot be undone.`)) return

    const results = await Promise.allSettled(
      ids.map((id) =>
        fetch(`/api/admin/crm/clients?id=${id}`, { method: "DELETE", credentials: "include" }).then(async (r) => {
          if (!r.ok) throw new Error(await deleteErrorMessage(r, "Failed to delete client"))
        })
      )
    )
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
    const failed = rejected.length
    if (failed === 0) {
      setToast({ message: `${ids.length} client${ids.length === 1 ? "" : "s"} deleted`, type: "success" })
    } else {
      const reason = rejected[0]?.reason instanceof Error ? ` ${rejected[0].reason.message}` : ""
      setToast({ message: `Deleted ${ids.length - failed} of ${ids.length}; ${failed} not deleted.${reason}`, type: "error" })
    }
    loadClients()
  }

  // Archive opportunity — fully optimistic.
  const handleArchiveOpportunity = async (clientId: string) => {
    const previousClient = clients.find(c => c.id === clientId)
    if (!previousClient) return

    const archivedAt = new Date().toISOString()
    // Optimistic update
    setClients(prev => prev.map(c => c.id === clientId ? { ...c, is_archived: true, archived_at: archivedAt } : c))
    setShowOpportunityForm(false)
    setIsEditingOpportunity(false)

    try {
      const response = await fetch("/api/admin/crm/clients", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ id: clientId, is_archived: true, archived_at: archivedAt }),
      })
      if (!response.ok) throw new Error("Failed to archive opportunity")
      setToast({ message: "Opportunity archived", type: "success" })
    } catch {
      // Rollback
      setClients(prev => prev.map(c => c.id === clientId ? previousClient : c))
      setToast({ message: "Failed to archive opportunity — reverted", type: "error" })
    }
  }

  // Permanent delete of an opportunity — for removing QA/test records. The
  // drawer does the two-step confirmation, so there's no native confirm here.
  const handleDeleteOpportunity = async (clientId: string) => {
    const previous = clients
    // Optimistic remove + close the drawer.
    setClients(prev => prev.filter(c => c.id !== clientId))
    setShowOpportunityForm(false)
    setIsEditingOpportunity(false)
    try {
      const response = await fetch(`/api/admin/crm/clients?id=${clientId}`, {
        method: "DELETE",
        credentials: "include",
      })
      if (!response.ok) throw new Error(await deleteErrorMessage(response, "Failed to delete opportunity"))
      setToast({ message: "Opportunity deleted", type: "success" })
      loadDashboard()
    } catch (err) {
      setClients(previous)
      setToast({ message: `${err instanceof Error ? err.message : "Failed to delete opportunity"} (reverted)`, type: "error" })
    }
  }

  // Restore archived opportunity — fully optimistic.
  const handleRestoreOpportunity = async (clientId: string) => {
    const previousClient = clients.find(c => c.id === clientId)
    if (!previousClient) return

    // Optimistic update
    setClients(prev => prev.map(c => c.id === clientId ? { ...c, is_archived: false, archived_at: undefined } : c))

    try {
      const response = await fetch("/api/admin/crm/clients", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ id: clientId, is_archived: false, archived_at: null }),
      })
      if (!response.ok) throw new Error("Failed to restore opportunity")
      setToast({ message: "Opportunity restored to active pipeline", type: "success" })
    } catch {
      setClients(prev => prev.map(c => c.id === clientId ? previousClient : c))
      setToast({ message: "Failed to restore opportunity — reverted", type: "error" })
    }
  }

  // Update client disposition via drag-and-drop in Kanban — fully optimistic.
  // The card lands in the new column instantly; rolls back if the API rejects.
  const handleUpdateClientDisposition = async (clientId: string, disposition: Disposition) => {
    const previousClient = clients.find(c => c.id === clientId)
    if (!previousClient) return

    const wasClosedWon = previousClient.disposition === "closed_won"
    const shouldAutoSetDocTo100 = disposition === "closed_won"
    const shouldAutoSetDocTo25 = wasClosedWon && disposition === "proposal" || disposition === "closed_lost"

    let docValue: DOC | undefined = undefined
    if (shouldAutoSetDocTo100) docValue = "100" as DOC
    else if (shouldAutoSetDocTo25) docValue = "25" as DOC

    // Optimistic update — drop the card in the new column immediately
    setClients(prev =>
      prev.map(c => {
        if (c.id === clientId) {
          const updates: Partial<Client> = { disposition }
          if (docValue) updates.doc = docValue
          return { ...c, ...updates }
        }
        return c
      })
    )

    try {
      const updatePayload: { id: string; disposition: Disposition; doc?: DOC } = { id: clientId, disposition }
      if (docValue) updatePayload.doc = docValue

      const response = await fetch("/api/admin/crm/clients", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(updatePayload),
      })
      if (!response.ok) throw new Error("Failed to update client")

      const successMessage = shouldAutoSetDocTo100
        ? "Opportunity moved to Closed Won (DOC set to 100%)"
        : shouldAutoSetDocTo25
          ? `Opportunity moved to ${disposition === "proposal" ? "Proposal" : "Closed Lost"} (DOC set to 25%)`
          : "Client moved"
      setToast({ message: successMessage, type: "success" })
    } catch {
      // Rollback: restore the previous client snapshot
      setClients(prev => prev.map(c => c.id === clientId ? previousClient : c))
      setToast({ message: "Failed to move client — reverted", type: "error" })
    }
  }

  // Edit client (open form)
  const handleEditClient = (client: Client) => {
    setEditingClient(client)
    const contacts = clientContactsToForm(client)
    setClientForm({
      company_name: client.company_name || client.name || "",
      department: client.department || "",
      contacts,
      status: client.status,
      next_followup_date: client.next_followup_date || "",
      notes: client.notes || "",
      source: client.source || "",
      is_opportunity: client.is_opportunity || false,
      opportunity_id: client.opportunity_id || "",
      assigned_to: client.assigned_to || "",
    })
    setShowClientForm(true)
  }

  // Edit opportunity (open form)
  const handleEditOpportunity = (client: Client) => {
    const contacts = clientContactsToForm(client)
    setOpportunityForm({
      company_name: client.company_name || client.name || "",
      existing_company_id: client.id,
      linked_company_id: null,
      contacts,
      title: client.title || "",
      status: client.status || "prospect",
      brand: client.brand || "",
      pitch_value: client.pitch_value ? String(client.pitch_value) : "",
      next_followup_date: client.next_followup_date || "",
      assigned_to: client.assigned_to || "",
      notes: client.notes || "",
      source: client.source || "",
      is_opportunity: true,
      disposition: client.disposition || "discovery",
      doc: client.doc || "",
      web_links: client.web_links || [],
      docs: client.docs || [],
      client_id: client.client_id || null,
    })
    setIsEditingOpportunity(true)
    setShowOpportunityForm(true)
  }

  // Handler for stacked kanban cards
  const handleStackedItemsClick = (opportunity: Client, linkedTasksList: Task[]) => {
    handleEditOpportunity(opportunity)
    if (linkedTasksList.length > 0) {
      setCurrentOpportunityForLinked(opportunity)
      setLinkedTasks(linkedTasksList)
      setLinkedClientForPanel(null)
      setShowLinkedTasksPanel(true)
    }
  }

  return {
    isSaving,
    isSavingOpportunity,
    handleSaveClient,
    handleSaveOpportunity,
    handleDeleteClient,
    handleBulkDeleteClients,
    handleArchiveOpportunity,
    handleDeleteOpportunity,
    handleRestoreOpportunity,
    handleUpdateClientDisposition,
    handleEditClient,
    handleEditOpportunity,
    handleStackedItemsClick,
  }
}

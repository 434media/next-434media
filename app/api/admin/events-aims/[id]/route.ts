import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin, requireFullAdmin } from "@/lib/auth"
import { 
  getAimsEventByIdFromFirestore,
  updateAimsEventInFirestore,
  deleteAimsEventFromFirestore
} from "@/lib/firestore-aims-events"
import { eventFormError, storedEventFields } from "@/lib/event-form"

// Check if user is authenticated and has workspace email
async function requireAdmin() {
  const session = await getSession()
  
  if (!session) {
    return { error: "Unauthorized", status: 401 }
  }
  
  if (!isAuthorizedAdmin(session.email)) {
    return { error: "Forbidden: Workspace email required", status: 403 }
  }
  
  return { session }
}

// GET - Fetch a single AIMS event (admin only)
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const { id } = await params
    const event = await getAimsEventByIdFromFirestore(id)
    
    if (!event) {
      return NextResponse.json(
        { error: "Event not found" },
        { status: 404 }
      )
    }

    return NextResponse.json({ event })
  } catch (error) {
    console.error("Error fetching AIMS event:", error)
    return NextResponse.json(
      { error: "Failed to fetch AIMS event" },
      { status: 500 }
    )
  }
}

// PUT - Update an AIMS event (admin only)
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const { id } = await params
    const body = await request.json()

    const invalid = eventFormError(body, false)
    if (invalid) {
      return NextResponse.json({ error: invalid }, { status: 400 })
    }

    const updatedEvent = await updateAimsEventInFirestore(id, storedEventFields(body, "AIMS ATX"))
    
    return NextResponse.json({ 
      success: true, 
      event: updatedEvent,
      message: "AIMS event updated successfully"
    })
  } catch (error) {
    console.error("Error updating AIMS event:", error)
    return NextResponse.json(
      { error: "Failed to update AIMS event" },
      { status: 500 }
    )
  }
}

// DELETE - Delete an AIMS event (admin only)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireFullAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const { id } = await params
    await deleteAimsEventFromFirestore(id)
    
    return NextResponse.json({ 
      success: true,
      message: "AIMS event deleted successfully"
    })
  } catch (error) {
    console.error("Error deleting AIMS event:", error)
    return NextResponse.json(
      { error: "Failed to delete AIMS event" },
      { status: 500 }
    )
  }
}

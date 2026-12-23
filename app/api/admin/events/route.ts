import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin } from "@/lib/auth"
import { 
  getEventsFromFirestore, 
  createEventInFirestore
} from "@/lib/firestore-events"
import { eventFormError, eventForForm, storedEventFields } from "@/lib/event-form"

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

// GET - Fetch all events (admin only)
export async function GET() {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const events = await getEventsFromFirestore()
    
    return NextResponse.json({ events: events.map((event) => eventForForm(event)) })
  } catch (error) {
    console.error("Error fetching events:", error)
    return NextResponse.json(
      { error: "Failed to fetch events" },
      { status: 500 }
    )
  }
}

// POST - Create a new event (admin only)
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    const body = await request.json()

    const invalid = eventFormError(body, true)
    if (invalid) {
      return NextResponse.json({ error: invalid }, { status: 400 })
    }

    const eventData = {
      ...storedEventFields(body),
      title: String(body.title).trim(),
      date: String(body.start_date).trim(),
      source: "manual" as const,
      isPast: body.status === "past",
    }

    const newEvent = await createEventInFirestore(eventData)
    
    return NextResponse.json({ 
      success: true, 
      event: newEvent,
      message: "Event created successfully"
    })
  } catch (error) {
    console.error("Error creating event:", error)
    return NextResponse.json(
      { error: "Failed to create event" },
      { status: 500 }
    )
  }
}

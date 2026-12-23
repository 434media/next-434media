import { type NextRequest, NextResponse } from "next/server"
import { getSession, isAuthorizedAdmin } from "@/lib/auth"
import {
  getAimsEventsFromFirestore,
  createAimsEventInFirestore,
  markPastAimsEventsInFirestore,
} from "@/lib/firestore-aims-events"
import { eventFormError, eventForForm, storedEventFields } from "@/lib/event-form"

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

export async function GET() {
  try {
    const authResult = await requireAdmin()
    if ("error" in authResult) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      )
    }

    await markPastAimsEventsInFirestore()

    const events = await getAimsEventsFromFirestore()

    return NextResponse.json({ events: events.map((event) => eventForForm(event, "AIMS ATX")) })
  } catch (error) {
    console.error("Error fetching AIMS events:", error)
    return NextResponse.json(
      { error: "Failed to fetch AIMS events" },
      { status: 500 }
    )
  }
}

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
      ...storedEventFields(body, "AIMS ATX"),
      title: String(body.title).trim(),
      date: String(body.start_date).trim(),
      source: "manual" as const,
      isPast: body.status === "past",
    }

    const newEvent = await createAimsEventInFirestore(eventData)

    return NextResponse.json({
      success: true,
      event: newEvent,
      message: "AIMS event created successfully"
    })
  } catch (error) {
    console.error("Error creating AIMS event:", error)
    return NextResponse.json(
      { error: "Failed to create AIMS event" },
      { status: 500 }
    )
  }
}

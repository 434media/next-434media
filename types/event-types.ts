export interface Event {
  id: string
  title: string
  description?: string
  date: string // YYYY-MM-DD format
  time?: string // HH:MM format
  end_date?: string // YYYY-MM-DD, when the event runs past its first day
  end_time?: string // HH:MM
  location?: string
  venue_name?: string
  venue_address?: string
  organizer?: string
  category?: "conference" | "workshop" | "meetup" | "networking" | "other"
  attendees?: number
  price?: string
  url?: string
  source?: "meetup" | "eventbrite" | "luma" | "manual"
  image?: string
  tags?: string // Comma-separated tags from Airtable
  isPast?: boolean // Auto-managed by Airtable system
  cancelled?: boolean
  is_virtual?: boolean // unset on older events: the form then goes by the location
  created_at?: string
  updated_at?: string
}

export interface CalendarDay {
  date: Date
  isCurrentMonth: boolean
  isToday: boolean
  events: Event[]
}

// What lib/event-parser.ts returns. The names are the ones the form on app/admin/events/page.tsx reads.
export interface ParsedEventData {
  title: string
  description: string
  start_date: string // YYYY-MM-DD, as the event page wrote it
  start_time: string // HH:MM, or "" for a date-only event
  end_date: string
  end_time: string
  location: string
  organizer: string
  attendees?: number
  image_url: string
  event_url: string
  source: "meetup" | "eventbrite" | "luma" | "manual"
}

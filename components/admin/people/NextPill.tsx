import { Pill } from "@/components/admin/review/DraftDrawer"

/**
 * Who acts next, after the row's status (Display Standard §3.14, Provisional): neutral, shown only when someone other
 * than the row's owner moves it next. A row with no pill waits on its owner. A long name is cut, with the full words on
 * hover. Shared by every To do row on Mine (components/admin/people/WaitingOnYou.tsx) and the Scout row
 * (components/admin/people/ScoutProposal.tsx).
 */
export function NextPill({ label }: { label?: string | null }) {
  if (!label) return null
  return <Pill title={`Next: ${label}`}><span className="max-w-xs truncate">Next: {label}</span></Pill>
}

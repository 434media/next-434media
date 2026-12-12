import { redirect } from "next/navigation"

// /hkgk has no page of its own yet; it opens on Believe. A temporary redirect
// (307), so the address stays free for a page of its own later.
export default function HkgkIndex() {
  redirect("/hkgk/believe")
}

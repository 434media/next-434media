import Link from "next/link"

/** Shipping and refund policy links, under Add to cart on the product page (Google's store review looks for them). */
export function PolicyLinks({ className = "" }: { className?: string }) {
  return (
    <p className={`text-xs font-medium text-white/80 ${className}`}>
      <Link href="/shipping-policy" className="underline underline-offset-2 hover:text-white">
        Shipping
      </Link>
      <span aria-hidden="true"> · </span>
      <Link href="/refund-policy" className="underline underline-offset-2 hover:text-white">
        Returns &amp; refunds
      </Link>
    </p>
  )
}

import Link from "next/link"
import { notFound } from "next/navigation"
import { getShopPolicy, POLICY_PAGES, type PolicyKind } from "@/lib/shop-policies"

/**
 * A shop policy page: Shopify's own text in the legal-page layout (Display and Design Standard 3.16), one column on
 * white. No "Last Updated" line: Shopify does not give the date its text changed, and the page never shows a load date.
 * An empty policy in Shopify is a 404, never placeholder text.
 */
export async function PolicyPage({ kind }: { kind: PolicyKind }) {
  const policy = await getShopPolicy(kind)
  if (!policy) notFound()

  return (
    <main className="bg-white py-16 sm:py-24">
      <div className="container mx-auto px-4 sm:px-6 lg:px-8 max-w-4xl">
        <h1 className="t-heading-xl text-neutral-900 mb-8">{policy.title || POLICY_PAGES[kind].title}</h1>

        <div
          className="text-neutral-700 [&_p]:mb-4 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-neutral-900 [&_h2]:mt-8 [&_h2]:mb-4 [&_h3]:font-semibold [&_h3]:text-neutral-900 [&_h3]:mt-6 [&_h3]:mb-3 [&_ul]:list-disc [&_ul]:pl-6 [&_ul]:mb-4 [&_ol]:list-decimal [&_ol]:pl-6 [&_ol]:mb-4 [&_li]:mb-2 [&_a]:text-emerald-600 [&_a:hover]:text-emerald-700"
          dangerouslySetInnerHTML={{ __html: policy.html }}
        />

        <div className="mt-12 pt-8 border-t border-neutral-200">
          <Link href="/shop" className="text-emerald-600 hover:text-emerald-700 font-medium flex items-center">
            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 mr-2" viewBox="0 0 20 20" fill="currentColor">
              <path
                fillRule="evenodd"
                d="M9.707 16.707a1 1 0 01-1.414 0l-6-6a1 1 0 010-1.414l6-6a1 1 0 011.414 1.414L5.414 9H17a1 1 0 110 2H5.414l4.293 4.293a1 1 0 010 1.414z"
                clipRule="evenodd"
              />
            </svg>
            Back to Shop
          </Link>
        </div>
      </div>
    </main>
  )
}

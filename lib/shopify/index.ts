import { SHOPIFY_GRAPHQL_API_ENDPOINT, TAGS } from "../constants"
import { isShopifyError } from "../type-guards"
import { ensureStartsWith } from "../utils"
import { revalidateTag } from "next/cache"
import { secretMatches } from "../secret-compare"
import { REMOVED_COLLECTIONS } from "../shopify-storefront-redirects"
import { NextResponse, NextRequest } from "next/server"
import { cookies, headers } from "next/headers"
import { cache } from "react"
import {
  Cart,
  Collection,
  Image,
  Menu,
  Page,
  Product,
  ShopifyAddToCartOperation,
  ShopifyCartOperation,
  ShopifyCollectionOperation,
  ShopifyCollectionProductsOperation,
  ShopifyCollectionsOperation,
  ShopifyCreateCartOperation,
  ShopifyMenuOperation,
  ShopifyPageOperation,
  ShopifyPagesOperation,
  ShopifyProductOperation,
  ShopifyProductRecommendationsOperation,
  ShopifyProductsOperation,
  ShopifyRemoveFromCartOperation,
  ShopifyUpdateCartOperation,
} from "./types"

import { 
  createCartMutation,
  addToCartMutation,
  removeFromCartMutation,
  editCartItemsMutation 
} from "./mutations/cart"

import { getCartQuery } from "./queries/cart"
import { 
  getCollectionQuery,
  getCollectionsQuery,
  getCollectionProductsQuery 
} from "./queries/collection"
import { getMenuQuery } from "./queries/menu"
import { getPageQuery, getPagesQuery } from "./queries/page-queries"
import { 
  getProductQuery,
  getProductsQuery,
  getProductRecommendationsQuery 
} from "./queries/product"

const domain = process.env.SHOPIFY_STORE_DOMAIN ? ensureStartsWith(process.env.SHOPIFY_STORE_DOMAIN, "https://") : ""
const endpoint = `${domain}${SHOPIFY_GRAPHQL_API_ENDPOINT}`
const key = process.env.SHOPIFY_STOREFRONT_ACCESS_TOKEN!
const HIDDEN_PRODUCT_TAG = "nextjs-frontend-hidden"
// Collections that still exist in Shopify but not on the site: it never lists one. A retired brand's page is "not found";
// the address of a removed collection goes to the shop (lib/shopify-storefront-redirects.ts).
const UNLISTED_COLLECTIONS = ["vemosvamos", ...REMOVED_COLLECTIONS]

interface Connection<T> {
  edges: Array<{ node: T }>
}

export async function shopifyFetch<T>({
  headers,
  query,
  variables,
}: {
  headers?: HeadersInit
  query: string
  variables?: Record<string, unknown>
}): Promise<{ status: number; body: T } | never> {
  try {
    if (!endpoint || !key) {
      throw new Error(
        `Shopify credentials not configured. Domain: ${domain ? 'set' : 'missing'}, Key: ${key ? 'set' : 'missing'}`
      );
    }

    const result = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Storefront-Access-Token": key,
        ...headers,
      },
      body: JSON.stringify({
        ...(query && { query }),
        ...(variables && { variables }),
      }),
    })

    const body = await result.json()

    if (body.errors) {
      throw body.errors[0]
    }

    return {
      status: result.status,
      body,
    }
  } catch (e: any) {
    if (isShopifyError(e)) {
      throw {
        cause: e.cause?.toString() || "unknown",
        status: e.status || 500,
        message: e.message,
        query,
      }
    }

    throw {
      error: e,
      query,
    }
  }
}

const removeEdgesAndNodes = <T>(array: Connection<T>): T[] => {
  return array.edges.map((edge) => edge.node);
};

const reshapeCart = (shopifyCart: any): Cart => {
  if (!shopifyCart?.cost?.totalTaxAmount) {
    shopifyCart.cost.totalTaxAmount = {
      amount: '0.0',
      currencyCode: shopifyCart.cost.totalAmount.currencyCode
    };
  }

  // Ensure all required cost properties are present
  if (!shopifyCart.cost.subtotalAmount) {
    shopifyCart.cost.subtotalAmount = {
      amount: shopifyCart.cost.totalAmount.amount,
      currencyCode: shopifyCart.cost.totalAmount.currencyCode
    };
  }

  // Ensure totalTaxAmount has non-undefined values
  const totalTaxAmount = {
    amount: shopifyCart.cost.totalTaxAmount?.amount || "0.0",
    currencyCode: shopifyCart.cost.totalTaxAmount?.currencyCode || shopifyCart.cost.totalAmount.currencyCode
  };

  return {
    id: shopifyCart.id || "",
    checkoutUrl: shopifyCart.checkoutUrl,
    totalQuantity: shopifyCart.totalQuantity,
    lines: removeEdgesAndNodes(shopifyCart.lines),
    cost: {
      subtotalAmount: shopifyCart.cost.subtotalAmount,
      totalAmount: shopifyCart.cost.totalAmount,
      totalTaxAmount: totalTaxAmount
    }
  };
};

const reshapeCollection = (
  shopifyCollection: any
): Collection | undefined => {
  if (!shopifyCollection || UNLISTED_COLLECTIONS.includes(shopifyCollection.handle)) {
    return undefined;
  }

  return {
    ...shopifyCollection,
    path: `/search/${shopifyCollection.handle}`,
    image: shopifyCollection.image
  };
};

const reshapeCollections = (collections: any[]): Collection[] => {
  const reshapedCollections: Collection[] = [];

  for (const collection of collections) {
    if (collection) {
      const reshapedCollection = reshapeCollection(collection);

      if (reshapedCollection) {
        reshapedCollections.push(reshapedCollection);
      }
    }
  }

  return reshapedCollections;
};

const reshapeImages = (images: Connection<Image>, productTitle: string): Image[] => {
  const flattened = removeEdgesAndNodes(images);

  return flattened.map((image) => {
    const filename = image?.url?.match(/.*\/(.*)\..*/)?.[1];
    const altText = image?.altText;
    return {
      ...image,
      altText: altText || `${productTitle} - ${filename}`
    };
  });
};

const reshapeProduct = (
  product: any,
  filterHiddenProducts: boolean = true
): Product | undefined => {
  if (
    !product ||
    (filterHiddenProducts && product.tags.includes(HIDDEN_PRODUCT_TAG))
  ) {
    return undefined;
  }

  const { images, variants, ...rest } = product;

  return {
    ...rest,
    images: reshapeImages(images, product.title),
    variants: removeEdgesAndNodes(variants)
  };
};

const reshapeProducts = (products: any[]): Product[] => {
  const reshapedProducts = [];

  for (const product of products) {
    if (product) {
      const reshapedProduct = reshapeProduct(product);

      if (reshapedProduct) {
        reshapedProducts.push(reshapedProduct);
      }
    }
  }

  return reshapedProducts;
};

// Update the createCart function to ensure it properly sets up the checkout URL

export async function createCart(): Promise<Cart> {
  try {
    const res = await shopifyFetch<ShopifyCreateCartOperation>({
      query: createCartMutation
    });

    // Check if the cart was created successfully and has a checkout URL
    if (!res.body.data.cartCreate.cart || !res.body.data.cartCreate.cart.checkoutUrl) {
      console.error("Shopify returned a cart without a checkout URL");
      // Create a basic cart structure with default values
      return {
        id: "",
        checkoutUrl: "",
        totalQuantity: 0,
        lines: [],
        cost: {
          subtotalAmount: { amount: "0", currencyCode: "USD" },
          totalAmount: { amount: "0", currencyCode: "USD" },
          totalTaxAmount: { amount: "0", currencyCode: "USD" },
        },
      };
    }

    return reshapeCart(res.body.data.cartCreate.cart);
  } catch (error) {
    console.error("Error creating cart:", error);
    // Return a default cart on error
    return {
      id: "",
      checkoutUrl: "",
      totalQuantity: 0,
      lines: [],
      cost: {
        subtotalAmount: { amount: "0", currencyCode: "USD" },
        totalAmount: { amount: "0", currencyCode: "USD" },
        totalTaxAmount: { amount: "0", currencyCode: "USD" },
      },
    };
  }
}

export async function addToCart(
  lines: { merchandiseId: string; quantity: number }[]
): Promise<Cart> {
  const cartId = (await cookies()).get('cartId')?.value!;
  const res = await shopifyFetch<ShopifyAddToCartOperation>({
    query: addToCartMutation,
    variables: {
      cartId,
      lines
    }
  });
  return reshapeCart(res.body.data.cartLinesAdd.cart);
}

export async function removeFromCart(lineIds: string[]): Promise<Cart> {
  const cartId = (await cookies()).get('cartId')?.value!;
  const res = await shopifyFetch<ShopifyRemoveFromCartOperation>({
    query: removeFromCartMutation,
    variables: {
      cartId,
      lineIds
    }
  });

  return reshapeCart(res.body.data.cartLinesRemove.cart);
}

export async function updateCart(
  lines: { id: string; merchandiseId: string; quantity: number }[]
): Promise<Cart> {
  const cartId = (await cookies()).get('cartId')?.value!;
  const res = await shopifyFetch<ShopifyUpdateCartOperation>({
    query: editCartItemsMutation,
    variables: {
      cartId,
      lines
    }
  });

  return reshapeCart(res.body.data.cartLinesUpdate.cart);
}

// Update the getCart function to handle errors better and ensure we have a valid cart

export async function getCart(): Promise<Cart | undefined> {
  try {
    const cartId = (await cookies()).get('cartId')?.value;

    if (!cartId) {
      return undefined;
    }

    const res = await shopifyFetch<ShopifyCartOperation>({
      query: getCartQuery,
      variables: { cartId }
    });

    // Old carts becomes `null` when you checkout.
    if (!res.body.data.cart) {
      // Remove the invalid cart ID cookie
      (await cookies()).delete('cartId');
      return undefined;
    }

    // Ensure the cart has a checkout URL
    if (!res.body.data.cart.checkoutUrl) {
      console.warn("Cart missing checkout URL, creating a new cart");
      // Remove the invalid cart ID cookie
      (await cookies()).delete('cartId');
      return undefined;
    }

    return reshapeCart(res.body.data.cart);
  } catch (error) {
    console.error("Error fetching cart:", error);
    // On error, clear the cart cookie to force creation of a new cart
    (await cookies()).delete('cartId');
    return undefined;
  }
}

export async function getCollection(
  handle: string
): Promise<Collection | undefined> {
  // 'use cache';
  // cacheTag(TAGS.collections);
  // cacheLife('days');

  const res = await shopifyFetch<ShopifyCollectionOperation>({
    query: getCollectionQuery,
    variables: {
      handle
    }
  });

  return reshapeCollection(res.body.data.collection);
}

export async function getCollectionProducts({
  collection,
  reverse,
  sortKey
}: {
  collection: string;
  reverse?: boolean;
  sortKey?: string;
}): Promise<Product[]> {
  // 'use cache';
  // cacheTag(TAGS.collections, TAGS.products);
  // cacheLife('days');

  const res = await shopifyFetch<ShopifyCollectionProductsOperation>({
    query: getCollectionProductsQuery,
    variables: {
      handle: collection,
      reverse,
      sortKey: sortKey === 'CREATED_AT' ? 'CREATED' : sortKey
    }
  });

  if (!res.body.data.collection) {
    console.log(`No collection found for \`${collection}\``);
    return [];
  }

  return reshapeProducts(
    removeEdgesAndNodes(res.body.data.collection.products)
  );
}

export async function getCollections(): Promise<Collection[]> {
  // 'use cache';
  // cacheTag(TAGS.collections);
  // cacheLife('days');

  const res = await shopifyFetch<ShopifyCollectionsOperation>({
    query: getCollectionsQuery
  });
  const shopifyCollections = removeEdgesAndNodes(res.body?.data?.collections);
  const collections = [
    {
      handle: '',
      title: 'All',
      description: 'All products',
      seo: {
        title: 'All',
        description: 'All products'
      },
      path: '/search',
      updatedAt: new Date().toISOString()
    },
    // Filter out the `hidden` collections.
    // Collections that start with `hidden-*` need to be hidden on the search page.
    ...reshapeCollections(shopifyCollections).filter(
      (collection) => !collection.handle.startsWith('hidden')
    )
  ];

  return collections;
}

export async function getMenu(handle: string): Promise<Menu[]> {
  // 'use cache';
  // cacheTag(TAGS.collections);
  // cacheLife('days');

  try {
    const res = await shopifyFetch<ShopifyMenuOperation>({
      query: getMenuQuery,
      variables: {
        handle
      }
    });

    return (
      res.body?.data?.menu?.items.map((item: { title: string; url: string }) => ({
        title: item.title,
        path: item.url
          .replace(domain, '')
          .replace('/collections', '/search')
          .replace('/pages', '')
      })) || []
    );
  } catch (error) {
    console.error('Error fetching Shopify menu:', error);
    // Return empty array on error so the page still loads
    return [];
  }
}

export async function getPage(handle: string): Promise<Page> {
  const res = await shopifyFetch<ShopifyPageOperation>({
    query: getPageQuery,
    variables: { handle }
  });

  return res.body.data.pageByHandle;
}

export async function getPages(): Promise<Page[]> {
  const res = await shopifyFetch<ShopifyPagesOperation>({
    query: getPagesQuery
  });

  return removeEdgesAndNodes(res.body.data.pages);
}

// React `cache` gives generateMetadata and the product page one Storefront call per request between them: the call is
// a POST, which Next.js does not memoize on its own.
export const getProduct = cache(async (handle: string): Promise<Product | undefined> => {
  // 'use cache';
  // cacheTag(TAGS.products);
  // cacheLife('days');

  try {
    const res = await shopifyFetch<ShopifyProductOperation>({
      query: getProductQuery,
      variables: {
        handle
      }
    });

    const product = res.body?.data?.product;
    if (product) return reshapeProduct(product, false);

    // A null product is Shopify's answer for a handle the storefront channel does not carry: archived, unpublished
    // or never existed. The caller renders a 404, so it is not an error and is not logged (TSK-53).
    if (product === null && res.status >= 200 && res.status < 300) return undefined;

    console.error('Unexpected Shopify product response:', handle, res.status);
    return undefined;
  } catch (error) {
    console.error('Error fetching product from Shopify:', handle, error);
    throw error;
  }
});

export async function getProductRecommendations(
  productId: string
): Promise<Product[]> {
  // 'use cache';
  // cacheTag(TAGS.products);
  // cacheLife('days');

  const res = await shopifyFetch<ShopifyProductRecommendationsOperation>({
    query: getProductRecommendationsQuery,
    variables: {
      productId
    }
  });

  return reshapeProducts(res.body.data.productRecommendations);
}

export async function getProducts({
  query,
  reverse,
  sortKey
}: {
  query?: string;
  reverse?: boolean;
  sortKey?: string;
}): Promise<Product[]> {
  // 'use cache';
  // cacheTag(TAGS.products);
  // cacheLife('days');

  const res = await shopifyFetch<ShopifyProductsOperation>({
    query: getProductsQuery,
    variables: {
      query,
      reverse,
      sortKey
    }
  });

  return reshapeProducts(removeEdgesAndNodes(res.body.data.products));
}

// This is called from `app/api/revalidate.ts` so providers can control revalidation logic.
export async function revalidate(req: NextRequest): Promise<NextResponse> {
  // We always need to respond with a 200 status code to Shopify,
  // otherwise it will continue to retry the request.
  const collectionWebhooks = [
    'collections/create',
    'collections/delete',
    'collections/update'
  ];
  const productWebhooks = [
    'products/create',
    'products/delete',
    'products/update'
  ];
  
  // Use await with headers() since it returns a Promise
  const headersList = await headers();
  const topic = headersList.get('x-shopify-topic') || 'unknown';
  
  const secret = req.nextUrl.searchParams.get('secret');
  const isCollectionUpdate = collectionWebhooks.includes(topic);
  const isProductUpdate = productWebhooks.includes(topic);

  // Constant time; unset secret never matches.
  if (!secretMatches(secret, process.env.SHOPIFY_REVALIDATION_SECRET)) {
    console.error('Invalid revalidation secret.');
    return NextResponse.json({ status: 401 });
  }

  if (!isCollectionUpdate && !isProductUpdate) {
    // We don't need to revalidate anything for any other topics.
    return NextResponse.json({ status: 200 });
  }

  if (isCollectionUpdate) {
    revalidateTag(TAGS.collections, 'default');
  }

  if (isProductUpdate) {
    revalidateTag(TAGS.products, 'default');
  }

  return NextResponse.json({ status: 200, revalidated: true, now: Date.now() });
}

export function createUrl(pathname: string, params: URLSearchParams | Record<string, string> = {}) {
  const searchParams = params instanceof URLSearchParams
    ? params
    : new URLSearchParams(Object.entries(params).filter(([_, value]) => value !== undefined));

  const paramsString = searchParams.toString();
  const queryString = paramsString.length > 0 ? `?${paramsString}` : '';

  return `${pathname}${queryString}`;
}

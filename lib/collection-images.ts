// The banner film of each shop collection, by its handle (for collection pages only), from our Firebase Storage bucket.
export const collectionBannerImages: Record<string, string> = {
  "txmx-boxing": "https://storage.googleapis.com/groovy-ego-462522-v2.firebasestorage.app/TXMX%20Hero%20Banner.mp4",
  milcityusa: "https://storage.googleapis.com/groovy-ego-462522-v2.firebasestorage.app/MilCity.mp4",
  devsa: "https://storage.googleapis.com/groovy-ego-462522-v2.firebasestorage.app/DEVSA%20Web%20Banner.mp4",
  "434-media": "https://storage.googleapis.com/groovy-ego-462522-v2.firebasestorage.app/MilCity.mp4",
}

/**
 * The banner of a collection. Undefined for a collection with none: CollectionBanner then shows its plain dark
 * background and the button.
 */
export function getCollectionBannerImage(handle: string): string | undefined {
  return Object.hasOwn(collectionBannerImages, handle) ? collectionBannerImages[handle] : undefined
}

/**
 * Check if the banner media is a video
 * @param url The media URL
 * @returns True if the URL is a video
 */
export function isVideoUrl(url: string): boolean {
  // Convert to lowercase for case-insensitive comparison
  const lowerUrl = url.toLowerCase()

  // Check for common video extensions
  // Also handle URLs with query parameters
  return (
    lowerUrl.endsWith(".mp4") ||
    lowerUrl.endsWith(".webm") ||
    lowerUrl.endsWith(".mov") ||
    lowerUrl.includes(".mp4?") ||
    lowerUrl.includes(".webm?") ||
    lowerUrl.includes(".mov?")
  )
}

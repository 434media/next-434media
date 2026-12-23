/**
 * Whether a value Instagram gives in a `follows_and_unfollows` breakdown counts toward this total. FOLLOWER and
 * NON_FOLLOWER both name a new follow. Instagram gives no unfollow count of its own, so that total is usually worked
 * out from the others.
 */
const FOLLOWS = new Set(["follower", "non_follower", "nonfollower", "follow", "follows"])
const UNFOLLOWS = new Set(["unfollow", "unfollows"])

export function isFollowDimension(field: "follows" | "unfollows", dimension: unknown): boolean {
  return (field === "follows" ? FOLLOWS : UNFOLLOWS).has(String(dimension).toLowerCase())
}

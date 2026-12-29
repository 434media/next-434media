import dns from "node:dns/promises"
import type { LookupAddress } from "node:dns"
import net from "node:net"
import { fetch as pinnedFetch, Agent } from "undici"

// SSRF-guarded fetch of a public asset URL. Moved unchanged from
// app/api/admin/crm/content-posts/ingest-asset/route.ts so the publisher's export
// attachment uses the same guard as admin ingestion.

// The ranges are matched by Node's own address parser (net.BlockList), never by the text of the address: one address has
// many spellings (::1 and 0:0:0:0:0:0:0:1, ::ffff:127.0.0.1 and ::ffff:7f00:1).
function ranges(family: "ipv4" | "ipv6", list: [network: string, prefix: number][]): net.BlockList {
  const out = new net.BlockList()
  for (const [network, prefix] of list) out.addSubnet(network, prefix, family)
  return out
}

const INTERNAL_V4 = ranges("ipv4", [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (incl. 169.254.169.254 metadata)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
])

// IPv6 the other way round: public only inside 2000::/3, the one block handed out for the internet. Loopback, link-local,
// private, multicast, NAT64 and an IPv4 address written as IPv6 are all outside it.
const GLOBAL_V6 = ranges("ipv6", [["2000::", 3]])
const SPECIAL_V6 = ranges("ipv6", [
  ["2001::", 23], // IETF, incl. Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
])

// True unless the address is a public one: anything private, loopback, link-local or reserved, v4 or v6, and anything
// that is not an address. Called on every address the host RESOLVES to, so it also covers hostnames that point at
// internal IPs.
export function ipInPrivateRange(ip: string): boolean {
  const fam = net.isIP(ip)
  if (fam === 4) return INTERNAL_V4.check(ip, "ipv4")
  if (fam === 6) return !GLOBAL_V6.check(ip, "ipv6") || SPECIAL_V6.check(ip, "ipv6")
  return true
}

// Block internal hosts to reduce SSRF surface. The asset URLs we expect are
// public CDN/generation outputs. We resolve the host and reject if ANY resolved
// address is internal — this catches DNS-rebinding hosts and IPv6 that a
// literal-string allowlist would miss. A host written as an address is refused
// outright. Async because of DNS.
export async function isSafeRemoteUrl(
  raw: string,
): Promise<{ url: URL; addresses: LookupAddress[] } | null> {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase() // strip IPv6 brackets
  if (host === "localhost" || host.endsWith(".local")) return null
  if (net.isIP(host)) return null // an asset's URL names its host; URL has already turned 2130706433 or 0x7f.1 into an IP
  let addrs: LookupAddress[]
  try {
    addrs = await dns.lookup(host, { all: true })
  } catch {
    return null // unresolvable → refuse
  }
  if (addrs.length === 0 || addrs.some((a) => ipInPrivateRange(a.address))) return null
  return { url: u, addresses: addrs }
}

// Pin the socket to the exact IP(s) we already validated as public, so fetch
// can't re-resolve the host to an internal address between our DNS check and the
// connect (DNS-rebinding / TOCTOU). SNI + TLS cert validation still use the
// hostname, so HTTPS works normally.
function pinnedAgent(addresses: LookupAddress[]): Agent {
  const lookup = (
    _hostname: string,
    options: { all?: boolean },
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    if (options?.all) callback(null, addresses)
    else callback(null, addresses[0].address, addresses[0].family)
  }
  return new Agent({ connect: { lookup: lookup as never } })
}

// Follow redirects MANUALLY, re-validating every hop against isSafeRemoteUrl and
// re-pinning to the freshly-validated IP. With redirect:"follow", a public URL
// could 30x-redirect to an internal host (e.g. cloud metadata at
// 169.254.169.254) and slip past the guard — the redirect target is never
// checked. This re-runs the guard on each Location and caps the chain length.
export async function fetchAllowingSafeRedirects(
  startUrl: URL,
  startAddresses: LookupAddress[],
  maxHops = 5,
  headers?: Record<string, string>,
): Promise<Response> {
  let current = startUrl
  let addresses = startAddresses
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = (await pinnedFetch(current.toString(), {
      redirect: "manual",
      dispatcher: pinnedAgent(addresses),
      ...(headers ? { headers } : {}),
    })) as unknown as Response
    if (res.status < 300 || res.status >= 400) return res
    const location = res.headers.get("location")
    if (!location) return res
    const next = await isSafeRemoteUrl(new URL(location, current).toString())
    if (!next) throw new Error("unsafe redirect target")
    current = next.url
    addresses = next.addresses
  }
  throw new Error("too many redirects")
}

/**
 * A fetch that connects only to the addresses it has just checked as public (CP-6): the host is resolved once, every
 * address must pass ipInPrivateRange, and the socket is pinned to them, so a DNS answer cannot change between the
 * check and the connect. Same call shape as global fetch for one hop; redirects stay with the caller (redirect: manual).
 */
export async function pinnedPublicFetch(url: URL, init: RequestInit = {}): Promise<Response> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  const addrs = await dns.lookup(host, { all: true })
  if (addrs.length === 0 || addrs.some((a) => ipInPrivateRange(a.address))) throw new Error("not_public")
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { cache: _cache, ...rest } = init
  return (await pinnedFetch(url.toString(), { ...(rest as object), dispatcher: pinnedAgent(addrs) })) as unknown as Response
}

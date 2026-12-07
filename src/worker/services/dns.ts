/**
 * DNS lookups over HTTPS (Cloudflare's public resolver), for custom domains: which CNAME a domain has, and which
 * nameservers its apex uses (to guess its DNS company). The only code that asks DNS; tests answer through setDnsLookup.
 */

export type DnsType = "CNAME" | "NS";
type Lookup = (name: string, type: DnsType) => Promise<string[] | null>;

/** DNS record type numbers as DNS-over-HTTPS JSON gives them. */
const TYPE_NUMBER: Record<DnsType, number> = { CNAME: 5, NS: 2 };
const TIMEOUT_MS = 4_000;

let override: Lookup | undefined;
let dohFetch: typeof fetch = (input, init) => fetch(input, init);

/** Tests answer DNS themselves (test/fixtures/dns.ts); undefined goes back to asking the resolver. */
export function setDnsLookup(f: Lookup | undefined) {
  override = f;
}

/** Tests play the resolver's HTTP answers to check the real lookup; undefined gives back the real fetch. */
export function setDnsFetch(f: typeof fetch | undefined) {
  dohFetch = f ?? ((input, init) => fetch(input, init));
}

/**
 * The records of `type` at `name`, lowercase and without the trailing dot: [] when it has none (or doesn't exist),
 * null when the resolver couldn't answer (down, slow, or a server failure), so callers can tell "no record" from
 * "couldn't check".
 */
export async function lookupDns(name: string, type: DnsType): Promise<string[] | null> {
  if (override) return override(name, type);
  try {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`;
    const res = await dohFetch(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = (await res.json()) as { Status?: number; Answer?: { type?: number; data?: string }[] };
    // 0: an answer; 3 (NXDOMAIN): the name doesn't exist, so it has no records. Anything else: no answer.
    if (data.Status === 3) return [];
    if (data.Status !== 0) return null;
    return (data.Answer ?? [])
      .filter((a) => a.type === TYPE_NUMBER[type] && typeof a.data === "string")
      .map((a) => a.data!.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean);
  } catch {
    return null;
  }
}

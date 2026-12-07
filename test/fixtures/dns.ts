/**
 * DNS answers for tests, keyed by type and name: "CNAME www.client.org", "NS client.org". services/dns.ts asks it
 * through setDnsLookup; a name with no entry has no records. A value of null stands for a resolver that couldn't answer.
 */
export type DnsRecords = Record<string, string[] | null>;

export function fakeDns(records: DnsRecords = {}): (name: string, type: "CNAME" | "NS") => Promise<string[] | null> {
  return async (name, type) => {
    const key = `${type} ${name.toLowerCase()}`;
    if (key in records) {
      const v = records[key];
      return v === null ? null : v!.map((r) => r.toLowerCase().replace(/\.$/, ""));
    }
    return [];
  };
}

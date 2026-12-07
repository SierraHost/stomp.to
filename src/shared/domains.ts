/**
 * Custom domains' rules that the Worker and the editor share: what a page's domain may be (parseHostname), which DNS
 * company runs it (companyForNs), the steps to point it at us (domainSteps), and the shapes the editor API answers
 * with. Nothing here imports server code.
 */

/** Second-level names sold like top-level ones: "shop.co.uk" is a domain, so "links.shop.co.uk" is its subdomain. */
const SECOND_LEVEL = new Set(["co.uk", "org.uk", "me.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "com.br", "com.mx", "co.za", "co.in", "com.sg"]);

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** A top-level domain in letters, or an international one in punycode. */
const TLD = /^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export const NOT_A_DOMAIN = "That isn't a domain. Type it like www.example.com.";
export const SITE_ADDRESS = "That address belongs to this site.";

export type ParsedHostname = { ok: true; hostname: string; apex: string; name: string } | { ok: false; message: string; suggestion?: string };

/**
 * A domain as someone types it ("https://WWW.Example.org/links"), as we store and connect it ("www.example.org"):
 * lowercase, without a scheme, path, query, fragment or trailing dot, international names in punycode. Refused: a port,
 * a user name, an IP address, a name that isn't a domain, the bare domain itself (a CNAME can't go there: we suggest
 * www.), and `reserved` hosts and anything under them (the site's own address, the CNAME target).
 * `apex` is the registered domain ("example.org", "shop.co.uk"); `name` is what comes before it ("www").
 */
export function parseHostname(raw: string, reserved: readonly string[]): ParsedHostname {
  const no = { ok: false as const, message: NOT_A_DOMAIN };
  let typed = raw.trim().toLowerCase();
  if (!typed || typed.length > 300) return no;
  typed = typed.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#\\]/)[0]!;
  // A port, a user name or brackets (IPv6) never belong in a domain.
  if (/[@:[\]\s]/.test(typed)) return no;
  typed = typed.replace(/\.$/, "");
  if (!typed) return no;
  let hostname: string;
  try {
    // The URL parser turns an international name into punycode ("bücher" → "xn--bcher-kva"), as DNS has it.
    hostname = new URL(`http://${typed}`).hostname.replace(/\.$/, "");
  } catch {
    return no;
  }
  if (hostname.length > 253) return no;
  const labels = hostname.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || !TLD.test(labels.at(-1)!)) return no;
  for (const r of reserved) {
    const host = r.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
    if (host && (hostname === host || hostname.endsWith(`.${host}`))) return { ok: false, message: SITE_ADDRESS };
  }
  const apexLabels = SECOND_LEVEL.has(labels.slice(-2).join(".")) ? 3 : 2;
  if (labels.length < apexLabels) return no;
  const apex = labels.slice(-apexLabels).join(".");
  if (hostname === apex) return { ok: false, message: `Use a subdomain like www.${apex}. We'll show you how to send ${apex} to it.`, suggestion: `www.${apex}` };
  return { ok: true, hostname, apex, name: labels.slice(0, -apexLabels).join(".") };
}

export type DnsCompanyId = "godaddy" | "namecheap" | "squarespace" | "cloudflare" | "ionos" | "porkbun" | "hostinger" | "wix" | "route53" | "other";

/**
 * A DNS company: its name, how its nameservers end (to guess it from the apex's NS records), its help page, and the
 * steps, with {name}, {target}, {hostname} and {apex} filled in by domainSteps. `cname` adds the record that points
 * the domain at us; `forward` sends the bare domain to it (shown for www only).
 */
export type DnsCompany = { id: DnsCompanyId; name: string; ns: string[]; help: string; cname: string[]; forward: string[] };

/** The day the steps below were last compared with each company's own help pages. */
export const DNS_STEPS_CHECKED = "2026-12-06";

const CNAME_FIELDS = "Type: CNAME. Name: {name}. Value: {target}.";

export const DNS_COMPANIES: readonly DnsCompany[] = [
  {
    id: "godaddy",
    name: "GoDaddy",
    ns: ["domaincontrol.com"],
    help: "https://www.godaddy.com/help/add-a-cname-record-19236",
    cname: [
      "Sign in to GoDaddy and open your Domain Portfolio. Select {apex}, then DNS.",
      "If there's already a record with the name {name}, select its pencil icon to edit it. Otherwise select Add New Record.",
      "Type: CNAME. Name: {name}. Value: {target}. Leave TTL as it is.",
      "Select Save.",
    ],
    forward: [
      "Under DNS, open Forwarding, then Add Forwarding, then Domain.",
      "Choose https://, enter {hostname}, and pick Permanent (301). Select Save.",
    ],
  },
  {
    id: "namecheap",
    name: "Namecheap",
    ns: ["registrar-servers.com"],
    help: "https://www.namecheap.com/support/knowledgebase/article.aspx/9646/2237/how-to-create-a-cname-record-for-your-domain/",
    cname: [
      "Sign in to Namecheap and open Domain List. Select Manage next to {apex}, then Advanced DNS.",
      "Under Host Records, delete any record with the host {name} (a new domain has one pointing at parkingpage.namecheap.com).",
      "Select Add New Record and choose CNAME Record. Host: {name}. Value: {target}.",
      "Select the check mark, then Save All Changes.",
    ],
    forward: [
      "In Advanced DNS, select Add New Record and choose URL Redirect Record. Host: @. Value: https://{hostname}. Choose Permanent (301).",
      "Select the check mark. Namecheap forwards http://{apex}; people who type https://{apex} may not be forwarded.",
    ],
  },
  {
    id: "squarespace",
    name: "Squarespace Domains",
    ns: ["squarespacedns.com", "googledomains.com"],
    help: "https://support.squarespace.com/hc/en-us/articles/31119879125645-DNS-records-for-web-hosting",
    cname: [
      "Sign in to Squarespace and open the Domains dashboard. Select {apex}, then DNS, then DNS Settings.",
      "If Squarespace Defaults has a record for {name}, delete the defaults with the trash can. This disconnects {apex} from a Squarespace site.",
      "Under Custom records, select Add record. Type: CNAME. Name: {name}. Data: {target}.",
      "Select Save.",
    ],
    forward: [
      "Open Website, then Domain Forwarding Rules, then Add rule. Subdomain: @. Website URL: {hostname}.",
      "Under Advanced settings, choose Permanent Redirect (301), then Save.",
    ],
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    ns: ["ns.cloudflare.com"],
    help: "https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-subdomain/",
    cname: [
      "Sign in to Cloudflare and select {apex}. Open DNS, then Records.",
      "Select Add record. Type: CNAME. Name: {name}. Target: {target}.",
      "Set Proxy status to DNS only (a grey cloud), then select Save.",
    ],
    forward: [
      "Add a record for {apex}: Type A, Name @, IPv4 address 192.0.2.1, Proxy status Proxied. It only lets the redirect run.",
      "Open Rules, then Create rule, then Redirect Rule. Send https://{apex}/* to https://{hostname}/${1}, status 301, keeping the query string.",
    ],
  },
  {
    id: "ionos",
    name: "IONOS",
    ns: ["ui-dns."],
    help: "https://www.ionos.com/help/domains/configuring-cname-records-for-subdomains/configuring-a-cname-record-for-a-subdomain/",
    cname: [
      "Sign in to IONOS and open Domains & SSL. Select the gear next to {apex}, then Manage Subdomains.",
      "Select the gear next to {name} (add the subdomain first if it isn't there), then DNS.",
      "Select Add record, then CNAME. Hostname: {name}. Point to: {target}.",
      "Select Save, and let it replace what {name} pointed to before.",
    ],
    forward: [
      "In Domains & SSL, select {apex}, then Details, then Adjust Destination, then Domain Forwarding.",
      "Choose Arbitrary URL: https://{hostname}, as an HTTP redirect (not a frame). Leave forwarding for the www subdomain off, then Save.",
    ],
  },
  {
    id: "porkbun",
    name: "Porkbun",
    ns: ["porkbun.com"],
    help: "https://kb.porkbun.com/article/231-how-to-add-dns-records-on-porkbun",
    cname: [
      "Sign in to Porkbun and open Domain Management. Under {apex}, select DNS.",
      "Delete any record whose host is {name} (or a * record pointing at pixie.porkbun.com).",
      "Type: CNAME. Host: {name}. Answer: {target}. Leave TTL as it is.",
      "Select Add.",
    ],
    forward: [
      "Under {apex}, open Details and select the edit icon next to URL Forwarding. Leave Hostname empty.",
      "Forward traffic to https://{hostname}, leave wildcard forwarding off, and under the advanced settings pick 301. Select Submit.",
    ],
  },
  {
    id: "hostinger",
    name: "Hostinger",
    ns: ["dns-parking.com"],
    help: "https://www.hostinger.com/support/4738777-how-to-manage-cname-records-on-hpanel",
    cname: [
      "Sign in to Hostinger's hPanel and open Domains. Select {apex}, then DNS / Nameservers.",
      "Delete any record named {name} first. If Hostinger CDN is on for {apex}, turn it off.",
      "Add a record. Type: CNAME. Name: {name}. Target: {target}.",
      "Select Add Record.",
    ],
    forward: ["Hostinger can't forward {apex} to a subdomain of itself. To send it to https://{hostname}, move its DNS to a company that can, like Cloudflare."],
  },
  {
    id: "wix",
    name: "Wix",
    ns: ["wixdns.net"],
    help: "https://support.wix.com/en/article/adding-or-updating-cname-records-in-your-wix-account",
    cname: [
      "Sign in to Wix and open Domains. Next to {apex}, select Domain Actions, then Manage DNS Records.",
      "If {name} is used by a Wix site, take it off that site first.",
      "Under CNAME (Aliases), select + Add Record. Host Name: {name}. Value: {target}.",
      "Select Save, then Save Changes.",
    ],
    forward: ["Wix forwards {apex} only to a Wix site. To send it to https://{hostname}, move its DNS to a company that can."],
  },
  {
    id: "route53",
    name: "Amazon Route 53",
    ns: ["awsdns-"],
    help: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html",
    cname: [
      "Sign in to the AWS console and open Route 53, then Hosted zones. Select {apex}.",
      "Select Create record. Record name: {name}. Record type: CNAME. Value: {target}.",
      "Select Create records.",
    ],
    forward: ["Route 53 can't forward {apex} by itself: it takes an S3 redirect bucket and CloudFront for https. Ask whoever set up AWS for you, or leave {apex} as it is."],
  },
  {
    id: "other",
    name: "Another company",
    ns: [],
    help: "https://www.cloudflare.com/learning/dns/dns-records/dns-cname-record/",
    cname: [
      "Sign in where you manage DNS for {apex}: often where you bought it.",
      "Find its DNS records (DNS, DNS settings, or Zone editor). Delete any record named {name}.",
      `Add a record. ${CNAME_FIELDS} Some companies want the full name, {hostname}, instead of {name}.`,
      "Save it.",
    ],
    forward: [
      "Look for Forwarding, Redirect or URL redirect on {apex}.",
      "Send {apex} to https://{hostname}, as a permanent (301) redirect.",
    ],
  },
];

/** The DNS company whose nameservers these are, from how they end, or null when they don't look like one we know. */
export function companyForNs(ns: readonly string[]): DnsCompanyId | null {
  for (const raw of ns) {
    const server = raw.trim().toLowerCase().replace(/\.$/, "");
    for (const c of DNS_COMPANIES) {
      for (const tail of c.ns) {
        // "ui-dns." stands for IONOS's servers under any top-level domain; "awsdns-" for Route 53's numbered ones.
        const match = tail.endsWith(".") || tail.endsWith("-") ? server.includes(tail) : server === tail || server.endsWith(`.${tail}`);
        if (match) return c.id;
      }
    }
  }
  return null;
}

/**
 * The company's steps with this domain filled in: `cname` (always) and `forward` (only for a www domain, the one
 * people expect the bare domain to reach).
 */
export function domainSteps(id: DnsCompanyId, v: { name: string; target: string; hostname: string; apex: string }): { cname: string[]; forward: string[] } {
  const company = DNS_COMPANIES.find((c) => c.id === id) ?? DNS_COMPANIES.find((c) => c.id === "other")!;
  const fill = (s: string) => s.replaceAll("{name}", v.name).replaceAll("{target}", v.target).replaceAll("{hostname}", v.hostname).replaceAll("{apex}", v.apex);
  return { cname: company.cname.map(fill), forward: v.name === "www" ? company.forward.map(fill) : [] };
}

/**
 * A page's domain as the editor shows it. `target`: where its CNAME must point. `problem`: what stops a pending one
 * going live. `keepsWorkingUntil`: set when the page has lost what covers it (milliseconds).
 */
export type DomainView = {
  hostname: string;
  apex: string;
  name: string;
  target: string;
  status: "pending" | "live";
  problem: string | null;
  dnsCompany: DnsCompanyId | null;
  keepsWorkingUntil: number | null;
  /** Set when a live domain stopped working: it's disconnected then unless it works again (milliseconds). */
  disconnectsAt: number | null;
};

/** The domain plan for a page, as the editor shows it: on (grace included), its status and period, and how it ends. */
export type DomainPlanView = { active: boolean; status: string | null; currentPeriodEnd: number | null; cancelAtPeriodEnd: boolean };

/**
 * Settings → Custom domain. `ready`: the database has its tables. `allowed`: this page may connect one now (`reason`
 * says why not, naming what the site sells). `offer`: the domain plan's yearly price where it's sold, else null.
 * `proOffer`: Pro's monthly price where people can buy it, else null. `plan`: this page's own domain plan. `pro`: the
 * page's Pro covers its domain. `agency`: an Agency account covers this page's domain.
 */
export type DomainState = {
  ready: boolean;
  allowed: boolean;
  reason: string | null;
  domain: DomainView | null;
  offer: { yearlyUsd: number } | null;
  proOffer: { monthlyUsd: number } | null;
  plan: DomainPlanView;
  pro: boolean;
  agency: boolean;
};

/** Settings' Custom domain row, in a line: what the page has, or what the row is for. */
export function domainRowDetail(s: DomainState | null): string {
  const d = s?.domain;
  if (!d) return "Use your own address";
  if (d.status === "pending") return d.disconnectsAt ? `${d.hostname} stopped working` : `Connecting ${d.hostname}`;
  if (d.keepsWorkingUntil) return `${d.hostname} · until ${new Date(d.keepsWorkingUntil).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}`;
  return d.hostname;
}

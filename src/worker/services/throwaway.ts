/**
 * Throwaway email addresses: inboxes anyone can open for a few minutes (tempy.email, mailinator.com and the like).
 * stomp.to doesn't take them for sign-in or invites: a page needs an owner who can always get back in, and throwaway
 * inboxes are how bulk, test and abuse accounts get made.
 *
 * Two checks, both on the address's mail servers (MX records, over Cloudflare's DNS-over-HTTPS) as well as its domain:
 * 1. The domain, or a domain it's under, is on the list in ../data/disposable-domains.txt: the throwaway domains that
 *    still receive mail, from github.com/disposable/disposable-email-domains (MIT). Refresh it with
 *    `node scripts/update-disposable-domains.mjs`. A listed domain whose mail all goes to HOSTED mailboxes (Google,
 *    Microsoft and the like) is let through: that's a school or business the list has by mistake, not an inbox
 *    anyone can open.
 * 2. Otherwise, its mail servers are under a listed domain, which catches a fresh domain a throwaway service points at
 *    its own servers before the list has it.
 * KEEP is never refused, whatever the list says, and its addresses skip the lookup. When the lookup fails or times out,
 * the list alone decides: a DNS hiccup shouldn't lock anyone out.
 */
import LIST from "../data/disposable-domains.txt?raw";
import { ServiceError } from "../errors";

export const THROWAWAY_EMAIL = "stomp.to doesn't take throwaway email addresses. Use an address you'll keep, so you can always get back into your page.";
export const THROWAWAY_INVITE = "That's a throwaway email address. Invite an address they'll keep.";

/**
 * Big real mailbox providers and the mail servers real domains use. Some have been on the list (on 2026-11-30:
 * yandex.net, improvmx.com and namecheap.com), so these win over it.
 */
export const KEEP: ReadonlySet<string> = new Set([
  // Mailboxes
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "rocketmail.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "aim.com", "proton.me", "protonmail.com", "pm.me", "hey.com", "fastmail.com",
  "zoho.com", "zohomail.com", "gmx.com", "gmx.net", "gmx.de", "web.de", "mail.com", "yandex.com", "yandex.ru", "yandex.net", "ya.ru",
  "tutanota.com", "tuta.io", "tutanota.de", "mailbox.org", "posteo.de", "hushmail.com", "qq.com", "163.com", "naver.com", "mail.ru",
  "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "cox.net", "charter.net", "earthlink.net", "orange.fr", "free.fr", "laposte.net",
  // Private relays that forward to a real inbox
  "duck.com", "mozmail.com", "privaterelay.appleid.com", "simplelogin.com", "simplelogin.co", "addy.io", "anonaddy.com", "passmail.net",
  // Mail servers and forwarders behind real domains
  "google.com", "outlook.office365.com", "protection.outlook.com", "messagingengine.com", "protonmail.ch", "improvmx.com",
  "forwardemail.net", "mx.cloudflare.net", "secureserver.net", "privateemail.com", "registrar-servers.com", "namecheap.com",
  "migadu.com", "titan.email", "emailsrvr.com", "mailgun.org", "sendgrid.net", "amazonses.com", "mimecast.com", "pphosted.com",
]);

/**
 * Mail servers that hold paid, per-person mailboxes, or front an organization's own (Google Workspace, Microsoft 365,
 * Rackspace, Proton, Fastmail, Zoho, iCloud, and the Proofpoint, Mimecast, Barracuda, Cisco and Symantec gateways).
 * Forwarders (ImprovMX, Cloudflare Email Routing...) aren't here: throwaway services use them too.
 */
const HOSTED: ReadonlySet<string> = new Set([
  "google.com", "googlemail.com", "protection.outlook.com", "mx.microsoft", "emailsrvr.com", "protonmail.ch", "messagingengine.com",
  "zoho.com", "zoho.eu", "zohomail.com", "icloud.com", "pphosted.com", "ppe-hosted.com", "mimecast.com", "barracudanetworks.com",
  "iphmx.com", "messagelabs.com",
]);

/** The domain and each one it's under, down to two labels: inbox.tempy.email, tempy.email. */
function* andParents(domain: string) {
  for (let d = domain; d.includes("."); d = d.slice(d.indexOf(".") + 1)) yield d;
}

const under = (set: ReadonlySet<string>, domain: string) => {
  for (const d of andParents(domain)) if (set.has(d)) return true;
  return false;
};

/** A listed domain (one a line, under a few "#" lines); "=domain" lines are public suffixes and match only themselves. */
const listed = (domain: string) => LIST.includes(`\n${domain}\n`);
const listedExactly = (domain: string) => LIST.includes(`\n=${domain}\n`);

/** Whether this domain, or one it's under (inbox.tempy.email is under tempy.email), is a throwaway service's. */
export function isThrowawayDomain(rawDomain: string): boolean {
  const domain = rawDomain.trim().toLowerCase().replace(/\.$/, "");
  if (under(KEEP, domain)) return false;
  if (listedExactly(domain)) return true;
  for (const d of andParents(domain)) if (listed(d)) return true;
  return false;
}

/** The mail servers a domain's email goes to (its MX hosts), lowercase without the trailing dot. */
export type MxResolver = (domain: string) => Promise<string[]>;

export const dohMx: MxResolver = async (domain) => {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) throw new Error(`DoH ${res.status}`);
  const body = (await res.json()) as { Answer?: { type: number; data: string }[] };
  return (body.Answer ?? []).flatMap((a) => (a.type === 15 ? [a.data.trim().split(/\s+/).pop()!.replace(/\.$/, "").toLowerCase()] : []));
};

let mxResolver: MxResolver = dohMx;

/** Swaps the MX lookup (tests use a fake so they never touch the network). */
export function setMxResolver(next: MxResolver) {
  mxResolver = next;
}

/**
 * Whether an address is a throwaway one: its domain is listed (unless all its mail goes to HOSTED mailboxes), or its
 * mail goes to a listed domain's servers.
 */
export async function isThrowawayEmail(email: string): Promise<boolean> {
  const domain = email.slice(email.lastIndexOf("@") + 1).trim().toLowerCase();
  if (!domain.includes(".") || under(KEEP, domain)) return false;
  const onList = isThrowawayDomain(domain);
  let servers: string[];
  try {
    servers = await mxResolver(domain);
  } catch (e) {
    console.warn("Throwaway check: mail-server lookup failed", domain, String(e));
    return onList;
  }
  if (onList) return !(servers.length > 0 && servers.every((host) => under(HOSTED, host)));
  return servers.some((host) => isThrowawayDomain(host));
}

/** Throws for a throwaway address, with `message` (the sign-in one unless an invite says otherwise). */
export async function assertNotThrowaway(email: string, message = THROWAWAY_EMAIL): Promise<void> {
  if (await isThrowawayEmail(email)) throw new ServiceError("invalid_input", message);
}

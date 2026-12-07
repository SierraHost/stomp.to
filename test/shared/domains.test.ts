import { describe, expect, it } from "vitest";
import { companyForNs, DNS_COMPANIES, DNS_STEPS_CHECKED, type DomainState, domainRowDetail, domainSteps, NOT_A_DOMAIN, parseHostname, SITE_ADDRESS } from "../../src/shared/domains";

const RESERVED = ["stomp.test", "domains.example.com"];

describe("parseHostname", () => {
  it("takes a domain however it's typed, as DNS has it", () => {
    expect(parseHostname(" https://WWW.Client.org/links?x=1#top ", [])).toEqual({ ok: true, hostname: "www.client.org", apex: "client.org", name: "www" });
    expect(parseHostname("links.shop.co.uk", [])).toEqual({ ok: true, hostname: "links.shop.co.uk", apex: "shop.co.uk", name: "links" });
    expect(parseHostname("www.client.org.", [])).toMatchObject({ ok: true, hostname: "www.client.org" });
    expect(parseHostname("go.links.client.org", [])).toEqual({ ok: true, hostname: "go.links.client.org", apex: "client.org", name: "go.links" });
  });

  it("turns international names into punycode", () => {
    expect(parseHostname("www.bücher.de", [])).toMatchObject({ ok: true, hostname: "www.xn--bcher-kva.de", apex: "xn--bcher-kva.de" });
    expect(parseHostname("www.пример.рф", [])).toMatchObject({ ok: true, hostname: "www.xn--e1afmkfd.xn--p1ai" });
  });

  it("refuses the bare domain, suggesting www", () => {
    expect(parseHostname("client.org", [])).toEqual({ ok: false, message: "Use a subdomain like www.client.org. We'll show you how to send client.org to it.", suggestion: "www.client.org" });
    expect(parseHostname("https://shop.co.uk/", [])).toMatchObject({ ok: false, suggestion: "www.shop.co.uk" });
  });

  it("refuses the site's own addresses and anything under them", () => {
    for (const h of ["stomp.test", "www.stomp.test", "x.domains.example.com", "domains.example.com", "A.B.STOMP.TEST"]) {
      expect(parseHostname(h, RESERVED), h).toEqual({ ok: false, message: SITE_ADDRESS });
    }
    // A look-alike isn't under them.
    expect(parseHostname("www.notstomp.test", RESERVED)).toMatchObject({ ok: true });
  });

  it("refuses what isn't a domain", () => {
    for (const h of ["", "  ", "www.client.org:8080", "-a.client.org", "a-.client.org", "192.168.1.10", "a..b.org", "localhost", "www.client.x", "www.client.123", "user@www.client.org", "[::1]", "*.client.org", "www.cli_ent.org", `${"a".repeat(64)}.client.org`, "co.uk", "http://0x7f.1/"]) {
      expect(parseHostname(h, RESERVED), JSON.stringify(h)).toMatchObject({ ok: false, message: NOT_A_DOMAIN });
    }
  });
});

describe("DNS companies", () => {
  it("is guessed from the apex's nameservers", () => {
    expect(companyForNs(["NS1.DOMAINCONTROL.COM."])).toBe("godaddy");
    expect(companyForNs(["kim.ns.cloudflare.com"])).toBe("cloudflare");
    expect(companyForNs(["dns1.registrar-servers.com"])).toBe("namecheap");
    expect(companyForNs(["ns-cloud-a1.googledomains.com"])).toBe("squarespace");
    expect(companyForNs(["ns1045.ui-dns.de"])).toBe("ionos");
    expect(companyForNs(["curitiba.ns.porkbun.com"])).toBe("porkbun");
    expect(companyForNs(["ns1.dns-parking.com"])).toBe("hostinger");
    expect(companyForNs(["ns2.wixdns.net"])).toBe("wix");
    expect(companyForNs(["ns-512.awsdns-00.net"])).toBe("route53");
    expect(companyForNs(["ns1.example.net"])).toBeNull();
    expect(companyForNs([])).toBeNull();
    // Only the end of the name counts: a look-alike isn't Cloudflare.
    expect(companyForNs(["ns.cloudflare.com.evil.example"])).toBeNull();
  });

  it("each has a help link and steps that name the record, and every company but 'other' has nameservers", () => {
    expect(DNS_STEPS_CHECKED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Set(DNS_COMPANIES.map((c) => c.id)).size).toBe(DNS_COMPANIES.length);
    for (const c of DNS_COMPANIES) {
      expect(c.help, c.id).toMatch(/^https:\/\//);
      expect(c.cname.join(" "), c.id).toContain("{name}");
      expect(c.cname.join(" "), c.id).toContain("{target}");
      expect(c.cname.join(" "), c.id).toContain("CNAME");
      expect(c.forward.length, c.id).toBeGreaterThan(0);
      if (c.id !== "other") expect(c.ns.length, c.id).toBeGreaterThan(0);
    }
  });

  it("fills in the domain, and gives forwarding steps only for www", () => {
    const v = { name: "www", target: "k7f3q9x2ab.domains.example.com", hostname: "www.client.org", apex: "client.org" };
    const steps = domainSteps("godaddy", v);
    expect(steps.cname.join(" ")).toContain("Name: www. Value: k7f3q9x2ab.domains.example.com.");
    expect(steps.forward.join(" ")).toContain("enter www.client.org");
    expect(domainSteps("namecheap", v).forward.join(" ")).toContain("Value: https://www.client.org.");
    expect(steps.cname.join(" ") + steps.forward.join(" ")).not.toMatch(/\{(name|target|hostname|apex)\}/);
    expect(domainSteps("godaddy", { ...v, name: "links", hostname: "links.client.org" }).forward).toEqual([]);
    expect(domainSteps("cloudflare", v).cname.join(" ")).toContain("DNS only");
  });
});

describe("the Custom domain row in Settings", () => {
  const base: DomainState = { ready: true, allowed: true, reason: null, domain: null, offer: null, proOffer: null, plan: { active: false, status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false }, pro: false, agency: false };
  const domain = { hostname: "www.client.org", apex: "client.org", name: "www", target: "abc.domains.example.com", problem: null, dnsCompany: null, keepsWorkingUntil: null, disconnectsAt: null };
  it("says what the page has, in a line", () => {
    expect(domainRowDetail(null)).toBe("Use your own address");
    expect(domainRowDetail(base)).toBe("Use your own address");
    expect(domainRowDetail({ ...base, domain: { ...domain, status: "pending" } })).toBe("Connecting www.client.org");
    expect(domainRowDetail({ ...base, domain: { ...domain, status: "pending", disconnectsAt: Date.UTC(2027, 0, 5) } })).toBe("www.client.org stopped working");
    expect(domainRowDetail({ ...base, domain: { ...domain, status: "live" } })).toBe("www.client.org");
    expect(domainRowDetail({ ...base, domain: { ...domain, status: "live", keepsWorkingUntil: Date.UTC(2027, 0, 5, 12) } })).toBe("www.client.org · until January 5");
  });
});

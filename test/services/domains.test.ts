import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainState } from "../../src/shared/domains";
import type { Env } from "../../src/worker/env";
import { setDnsLookup } from "../../src/worker/services/dns";
import { setHostnamesFetch } from "../../src/worker/services/hostnames";
import { owner } from "../api";
import { fakeCloudflare, type FakeCloudflare, offlineCloudflareFetch } from "../fixtures/cloudflare";
import { type DnsRecords, fakeDns } from "../fixtures/dns";
import { domainCall } from "../fixtures/domains";
import { giveAgency, giveDomainPlan, givePro } from "../fixtures/plans";
import { call, signIn, uniqueHandle } from "../helpers";

let fake: FakeCloudflare;
let dns: DnsRecords;
beforeEach(() => {
  fake = fakeCloudflare();
  setHostnamesFetch(fake.fetch);
  dns = {};
  setDnsLookup(fakeDns(dns));
});
afterEach(() => {
  setHostnamesFetch(offlineCloudflareFetch);
  setDnsLookup(fakeDns());
  vi.restoreAllMocks();
});

/** A domain nobody else in the test database has: www.<random>.org. */
const freshDomain = (name = "www") => `${name}.${uniqueHandle("client")}.org`;

/** Someone with a page an Agency account covers (their own account has Agency). */
async function clientPage() {
  const o = await owner("dom");
  await giveAgency(o.userId);
  return o;
}

const connect = (cookie: string, hostname: string, extra: Parameters<typeof domainCall>[1] = {}) => domainCall("/api/page/domain", { method: "PUT", cookie, json: { hostname }, ...extra });
const state = async (cookie: string, extra: Parameters<typeof domainCall>[1] = {}) => {
  const res = await domainCall("/api/page/domain", { cookie, ...extra });
  expect(res.status).toBe(200);
  return (await res.json()) as DomainState;
};
const body = async (res: Response) => (await res.json()) as { error: string; message: string } & DomainState;
const creates = () => fake.calls.filter((c) => c.method === "POST");
const reads = () => fake.calls.filter((c) => c.method === "GET" && /custom_hostnames\/[^?]+$/.test(c.path));

describe("connecting a domain", () => {
  it("connects a client page's domain, as typed, with its own CNAME target", async () => {
    const o = await clientPage();
    const domain = freshDomain();
    const res = await connect(o.cookie, `https://${domain.toUpperCase()}/`);
    expect(res.status).toBe(200);
    const s = await body(res);
    expect(s).toMatchObject({ ready: true, allowed: true, reason: null, agency: true });
    expect(s.domain).toMatchObject({ hostname: domain, name: "www", status: "pending", keepsWorkingUntil: null });
    expect(s.domain!.target).toMatch(/^[a-z2-7]{10}\.domains\.example\.com$/);
    expect(creates()).toHaveLength(1);
    expect(creates()[0]!.body.hostname).toBe(domain);
    const people = (await (await call("/api/page/people", { cookie: o.cookie })).json()) as { activity: { action: string }[] };
    expect(people.activity.map((a) => a.action)).toContain("connected a custom domain");
  });

  it("guesses the DNS company from the domain's nameservers", async () => {
    const o = await clientPage();
    const domain = freshDomain();
    dns[`NS ${domain.slice(4)}`] = ["ns1.domaincontrol.com."];
    expect((await body(await connect(o.cookie, domain))).domain?.dnsCompany).toBe("godaddy");
  });

  it("is for pages with Pro, an Agency account or a domain plan, where the site sells them; any page where it sells none", async () => {
    const o = await owner("dom");
    const refused = await connect(o.cookie, freshDomain());
    expect(refused.status).toBe(422);
    const all = "A custom domain comes with Pro ($15 a month) or Agency, or on its own for $15 a year.";
    expect(await body(refused)).toMatchObject({ error: "limit_reached", message: all });
    expect(await state(o.cookie)).toMatchObject({ allowed: false, reason: all, offer: { yearlyUsd: 15 }, proOffer: { monthlyUsd: 15 }, pro: false, agency: false });
    // None sold: any page.
    expect((await connect(o.cookie, freshDomain(), { env: { STRIPE_DOMAIN_PRICE_ID: "", STRIPE_AGENCY_PRICE_ID: "", STRIPE_PRO_PRICE_ID: "" } })).status).toBe(200);

    // A domain plan covers a page too.
    const p = await owner("dom");
    await giveDomainPlan(p.page.id);
    expect((await connect(p.cookie, freshDomain())).status).toBe(200);
    expect(await state(p.cookie)).toMatchObject({ allowed: true, plan: { active: true }, pro: false, agency: false });
  });

  it("says why a page can't have one, naming only what the site sells, with its prices", async () => {
    const o = await owner("dom");
    const reason = async (extra: Partial<Env>) => (await body(await connect(o.cookie, freshDomain(), { env: extra }))).message;
    expect(await reason({ STRIPE_DOMAIN_PRICE_ID: "" })).toBe("A custom domain comes with Pro ($15 a month) or Agency.");
    expect(await reason({ STRIPE_AGENCY_PRICE_ID: "" })).toBe("A custom domain comes with Pro ($15 a month), or on its own for $15 a year.");
    expect(await reason({ STRIPE_PRO_PRICE_ID: "" })).toBe("A custom domain comes with Agency, or on its own for $15 a year.");
    expect(await reason({ STRIPE_PRO_PRICE_ID: "", STRIPE_AGENCY_PRICE_ID: "" })).toBe("A custom domain comes with a domain plan ($15 a year).");
    expect(await reason({ STRIPE_PRO_PRICE_ID: "", STRIPE_DOMAIN_PRICE_ID: "" })).toBe("A custom domain comes with Agency. This page needs to be a client page of an Agency account.");
    expect(await reason({ STRIPE_AGENCY_PRICE_ID: "", STRIPE_DOMAIN_PRICE_ID: "" })).toBe("A custom domain comes with Pro ($15 a month).");
    // Pro is sold only with a fee and the store on, as the editor sells it: without either, the reason leaves it out.
    expect(await reason({ PLATFORM_FEE_PERCENT: "0" })).toBe("A custom domain comes with Agency, or on its own for $15 a year.");
    expect(await reason({ STORE_ENABLED: "" })).toBe("A custom domain comes with Agency, or on its own for $15 a year.");
    expect(await state(o.cookie, { env: { STORE_ENABLED: "" } })).toMatchObject({ proOffer: null });
  });

  it("is for a page with Pro, its grace days included", async () => {
    const o = await owner("dom");
    await givePro(o.page.id);
    expect((await connect(o.cookie, freshDomain())).status).toBe(200);
    expect(await state(o.cookie)).toMatchObject({ allowed: true, reason: null, pro: true, agency: false, plan: { active: false } });

    // Its paid period ended yesterday, and a late renewal may still come: still covered.
    const late = await owner("dom");
    await givePro(late.page.id, { periodEnd: Date.now() - 86_400_000 });
    expect((await connect(late.cookie, freshDomain())).status).toBe(200);

    // Cancelled: not covered.
    const ended = await owner("dom");
    await givePro(ended.page.id, { status: "canceled" });
    expect((await connect(ended.cookie, freshDomain())).status).toBe(422);
    expect(await state(ended.cookie)).toMatchObject({ allowed: false, pro: false });
  });

  it("is for owners and admins", async () => {
    const o = await clientPage();
    const email = `${uniqueHandle("ed")}@example.com`;
    const invite = await call("/api/page/people", { method: "POST", cookie: o.cookie, json: { email, role: "editor" } });
    const t = new URL(((await invite.json()) as { devLink: string }).devLink).searchParams.get("t")!;
    const editor = await signIn(email);
    const joined = await call("/invite", { method: "POST", cookie: editor, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t }).toString() });
    const cookie = `${editor}; ${(joined.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0]}`;
    const res = await connect(cookie, freshDomain());
    expect(res.status).toBe(401);
    expect((await body(res)).message).toBe("Only the page's owner or an admin can do that.");
    expect((await domainCall("/api/page/domain", { cookie })).status).toBe(401);
  });

  it("is one domain a page, one page a domain, and never the bare domain or the site's own", async () => {
    const o = await clientPage();
    const domain = freshDomain();
    expect((await connect(o.cookie, domain)).status).toBe(200);
    const second = await connect(o.cookie, freshDomain());
    expect(second.status).toBe(422);
    expect((await body(second)).message).toBe("This page already has a custom domain. Remove it to connect another.");

    const other = await clientPage();
    const same = await connect(other.cookie, domain);
    expect(same.status).toBe(400);
    expect((await body(same)).message).toBe("That domain is already connected to another page.");
    const bare = await connect(other.cookie, domain.slice(4));
    expect(bare.status).toBe(400);
    expect((await body(bare)).message).toBe(`Use a subdomain like ${domain}. We'll show you how to send ${domain.slice(4)} to it.`);
    for (const ours of ["www.stomp.test", "abc.domains.example.com", "links.stomp.test"]) {
      const res = await connect(other.cookie, ours);
      expect(res.status, ours).toBe(400);
      expect((await body(res)).message, ours).toBe("That address belongs to this site.");
    }
    expect(creates()).toHaveLength(1);
  });

  it("checks the domain like any text and link", async () => {
    const o = await clientPage();
    const words = await connect(o.cookie, `badword.${uniqueHandle("x")}.org`);
    expect(words.status).toBe(422);
    expect((await body(words)).error).toBe("content_blocked");
    const malware = await connect(o.cookie, `www.${uniqueHandle("x")}.malware.test`);
    expect(malware.status).toBe(422);
    expect((await body(malware)).error).toBe("content_blocked");
    expect(creates()).toHaveLength(0);
  });

  it("allows 10 connections a day per person", async () => {
    const o = await clientPage();
    for (let i = 0; i < 10; i++) {
      expect((await connect(o.cookie, freshDomain())).status).toBe(200);
      expect((await domainCall("/api/page/domain", { method: "DELETE", cookie: o.cookie })).status).toBe(200);
    }
    const res = await connect(o.cookie, freshDomain());
    expect(res.status).toBe(429);
    expect((await body(res)).message).toBe("You've connected 10 domains today. Try again tomorrow.");
  });

  it("leaves nothing behind when Cloudflare refuses or doesn't answer, and takes back a hostname of ours no page holds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const o = await clientPage();
    const elsewhere = freshDomain();
    fake.claimElsewhere(elsewhere);
    const taken = await connect(o.cookie, elsewhere);
    expect(taken.status).toBe(400);
    expect((await body(taken)).message).toBe("That domain is set up with another service on Cloudflare. Remove it there, then try again.");
    expect((await state(o.cookie)).domain).toBeNull();

    const refused = freshDomain();
    fake.refuse(refused, "That hostname is not allowed.");
    const invalid = await connect(o.cookie, refused);
    expect(invalid.status).toBe(400);
    expect((await body(invalid)).message).toBe("Cloudflare can't use that domain: That hostname is not allowed.");
    expect((await state(o.cookie)).domain).toBeNull();

    fake.down = true;
    const down = await connect(o.cookie, freshDomain());
    expect(down.status).toBe(503);
    expect((await body(down)).message).toBe("We couldn't reach Cloudflare. Try again in a minute.");
    fake.down = false;
    expect((await state(o.cookie)).domain).toBeNull();

    const orphan = freshDomain();
    const id = fake.add(orphan);
    const before = creates().length;
    expect((await connect(o.cookie, orphan)).status).toBe(200);
    expect(creates()).toHaveLength(before + 1);
    expect(fake.hostnames.size).toBe(1);
    const row = await env.DB.prepare("SELECT cf_id FROM page_domains WHERE hostname = ?").bind(orphan).first<{ cf_id: string }>();
    expect(row?.cf_id).toBe(id);
  });

  it("never blames the domain when Cloudflare refuses our API token", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const o = await clientPage();
    const notWorking = "Custom domains aren't working right now. Try again later.";
    // As Cloudflare answered a wrong token live.
    fake.tokenRefused = { status: 400, code: 9106, message: "Authentication failed (status: 400)" };
    const wrong = await connect(o.cookie, freshDomain());
    expect(wrong.status).toBe(503);
    expect(await body(wrong)).toMatchObject({ error: "not_ready", message: notWorking });
    expect((await state(o.cookie)).domain).toBeNull();
    // Nothing was made, so nothing is looked for to take back.
    expect(fake.calls.map((c) => c.method)).toEqual(["POST"]);
    fake.tokenRefused = { status: 403, code: 9109, message: "Unauthorized to access requested resource" };
    expect(await body(await connect(o.cookie, freshDomain()))).toMatchObject({ error: "not_ready", message: notWorking });

    // Removing says the same, and keeps the domain until Cloudflare takes the token again.
    fake.tokenRefused = null;
    expect((await connect(o.cookie, freshDomain())).status).toBe(200);
    fake.tokenRefused = { status: 401, code: 10000, message: "Authentication error" };
    const remove = await domainCall("/api/page/domain", { method: "DELETE", cookie: o.cookie });
    expect(remove.status).toBe(503);
    expect((await body(remove)).message).toBe(notWorking);
    expect((await state(o.cookie)).domain).not.toBeNull();
  });
});

describe("no hostname is left at Cloudflare", () => {
  it("when the domain is removed while Cloudflare is making it", async () => {
    const o = await clientPage();
    const domain = freshDomain();
    // The DELETE lands while the create is on its way: the row goes before it has Cloudflare's id.
    setHostnamesFetch(async (input, init) => {
      if (new Request(input, init).method === "POST") expect((await domainCall("/api/page/domain", { method: "DELETE", cookie: o.cookie })).status).toBe(200);
      return fake.fetch(input, init);
    });
    expect((await connect(o.cookie, domain)).status).toBe(200);
    setHostnamesFetch(fake.fetch);
    expect((await state(o.cookie)).domain).toBeNull();
    expect(fake.hostnames.size).toBe(0);
  });

  it("when the create times out after Cloudflare made the hostname", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const o = await clientPage();
    const domain = freshDomain();
    setHostnamesFetch(async (input, init) => {
      if (new Request(input, init).method === "POST") {
        await fake.fetch(input, init);
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return fake.fetch(input, init);
    });
    expect((await connect(o.cookie, domain)).status).toBe(503);
    expect((await state(o.cookie)).domain).toBeNull();
    expect(fake.hostnames.size).toBe(0);
  });

  it("when a domain whose Cloudflare id was never stored is removed", async () => {
    const o = await clientPage();
    const domain = freshDomain();
    fake.add(domain);
    await env.DB.prepare("INSERT INTO page_domains (page_id, hostname, token, status, created_by, created_at, checked_at) VALUES (?, ?, 'abcdefghij', 'pending', ?, ?, ?)").bind(o.page.id, domain, o.userId, Date.now(), Date.now()).run();
    expect((await domainCall("/api/page/domain", { method: "DELETE", cookie: o.cookie })).status).toBe(200);
    expect(fake.hostnames.size).toBe(0);
    expect((await state(o.cookie)).domain).toBeNull();
  });
});

describe("checking a domain", () => {
  it("goes live when Cloudflare says active and the CNAME points at its own target", async () => {
    const o = await clientPage();
    const domain = freshDomain();
    const { domain: view } = await body(await connect(o.cookie, domain));
    expect((await state(o.cookie)).domain?.problem).toBe(`We can't see a CNAME record for ${domain} yet. DNS changes can take up to a few hours.`);
    dns[`CNAME ${domain}`] = [`${view!.target}.`];
    // Within 10 seconds of the last check, Cloudflare isn't asked again.
    const asked = reads().length;
    await state(o.cookie);
    expect(reads()).toHaveLength(asked);
    vi.useFakeTimers({ now: Date.now() + 11_000, toFake: ["Date"] });
    try {
      expect((await state(o.cookie)).domain?.problem).toBe("Your DNS is right. The secure connection is being set up; this usually takes a few minutes.");
      fake.setStatus(domain, "pending", ["custom hostname does not CNAME to this zone."]);
      vi.setSystemTime(Date.now() + 11_000);
      expect((await state(o.cookie)).domain?.problem).toBe("Cloudflare says: custom hostname does not CNAME to this zone.");
      fake.activate(domain);
      vi.setSystemTime(Date.now() + 11_000);
      expect((await state(o.cookie)).domain).toMatchObject({ status: "live", problem: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a domain whose CNAME points at another connection's target", async () => {
    const a = await clientPage();
    const domain = freshDomain();
    const first = (await body(await connect(a.cookie, domain))).domain!;
    dns[`CNAME ${domain}`] = [first.target];
    fake.activate(domain);
    vi.useFakeTimers({ now: Date.now() + 11_000, toFake: ["Date"] });
    try {
      expect((await state(a.cookie)).domain?.status).toBe("live");
    } finally {
      vi.useRealTimers();
    }
    expect((await domainCall("/api/page/domain", { method: "DELETE", cookie: a.cookie })).status).toBe(200);

    // The record still points at A's old target. Page B connects the same domain, and Cloudflare calls it active at once.
    const b = await clientPage();
    const second = (await body(await connect(b.cookie, domain))).domain!;
    expect(second.target).not.toBe(first.target);
    fake.activate(domain);
    vi.useFakeTimers({ now: Date.now() + 11_000, toFake: ["Date"] });
    try {
      expect((await state(b.cookie)).domain).toMatchObject({ status: "pending", problem: `${domain} points to ${first.target}. It needs to point to ${second.target}.` });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when Cloudflare no longer has it, and when DNS couldn't be checked", async () => {
    const o = await clientPage();
    const domain = freshDomain();
    await connect(o.cookie, domain);
    dns[`CNAME ${domain}`] = null;
    vi.useFakeTimers({ now: Date.now() + 11_000, toFake: ["Date"] });
    try {
      expect((await state(o.cookie)).domain?.problem).toBe("We couldn't check your DNS just now. We'll try again.");
      fake.hostnames.clear();
      vi.setSystemTime(Date.now() + 11_000);
      expect((await state(o.cookie)).domain?.problem).toBe("Cloudflare no longer has this domain. Remove it and connect it again.");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("removing a domain", () => {
  it("removes it at Cloudflare, then here; keeps it when Cloudflare doesn't answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const o = await clientPage();
    await connect(o.cookie, freshDomain());
    fake.down = true;
    const down = await domainCall("/api/page/domain", { method: "DELETE", cookie: o.cookie });
    expect(down.status).toBe(503);
    expect((await body(down)).message).toBe("We couldn't reach Cloudflare to remove it. Try again in a minute.");
    fake.down = false;
    expect((await state(o.cookie)).domain).not.toBeNull();
    const removed = await domainCall("/api/page/domain", { method: "DELETE", cookie: o.cookie });
    expect(removed.status).toBe(200);
    expect((await body(removed)).domain).toBeNull();
    expect(fake.hostnames.size).toBe(0);
    const people = (await (await call("/api/page/people", { cookie: o.cookie })).json()) as { activity: { action: string }[] };
    expect(people.activity.map((a) => a.action)).toContain("removed the custom domain");
  });
});

describe("custom domains on and off", () => {
  it("are off without their settings: the routes answer 404 and the editor's config says so", async () => {
    const o = await clientPage();
    for (const [method, path] of [["GET", "/api/page/domain"], ["PUT", "/api/page/domain"], ["DELETE", "/api/page/domain"]] as const) {
      const res = await call(path, { method, cookie: o.cookie, json: method === "PUT" ? { hostname: freshDomain() } : undefined });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(((await res.json()) as { message: string }).message).toBe("Custom domains aren't on for this site.");
    }
    expect(await (await call("/api/config")).json()).toMatchObject({ customDomains: false });
    expect(await (await domainCall("/api/config")).json()).toMatchObject({ customDomains: true });
  });
});

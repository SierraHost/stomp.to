import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import LIST from "../../src/worker/data/disposable-domains.txt?raw";
import { loginTokens } from "../../src/worker/db/schema";
import { isThrowawayDomain, isThrowawayEmail, KEEP, setMxResolver, THROWAWAY_EMAIL, THROWAWAY_INVITE } from "../../src/worker/services/throwaway";
import type { PageView } from "../../src/worker/services/pages";
import { call, db, signIn, uniqueHandle } from "../helpers";
import { offlineMx } from "../fixtures/mx";

afterEach(() => setMxResolver(offlineMx));

describe("throwaway email domains", () => {
  it("are refused, with any subdomain and in any case", () => {
    for (const domain of ["tempy.email", "TEMPY.EMAIL", "inbox.tempy.email", "mailinator.com", "guerrillamail.com", "10minutemail.com"]) expect(isThrowawayDomain(domain), domain).toBe(true);
  });

  it("leave real domains alone", () => {
    for (const domain of ["example.com", "stomp.to", "example.org", "email", "co.uk", ""]) expect(isThrowawayDomain(domain), domain).toBe(false);
  });

  it("match public suffixes on the list only exactly: anyone can register under pp.ua or ddns.net", () => {
    expect(isThrowawayDomain("pp.ua")).toBe(true);
    for (const domain of ["shop.pp.ua", "school57.msk.ru", "acme.zone.id", "home.ddns.net", "mail.family.hopto.org"]) expect(isThrowawayDomain(domain), domain).toBe(false);
  });

  it("never include a big real provider or the mail servers real domains use, whatever the list says", () => {
    // yandex.net, improvmx.com and namecheap.com were on the list on 2026-11-30: KEEP is what lets their people in.
    for (const domain of KEEP) expect(isThrowawayDomain(domain), domain).toBe(false);
    for (const domain of ["gmail.com", "outlook.com", "icloud.com", "proton.me", "duck.com", "mozmail.com", "privaterelay.appleid.com", "yandex.net", "mx.yandex.net", "mx1.improvmx.com", "aspmx.l.google.com"])
      expect(isThrowawayDomain(domain), domain).toBe(false);
  });

  it("come from a full list that says when it was fetched", () => {
    expect(/^# Fetched \d{4}-\d{2}-\d{2}$/m.test(LIST), "the list's '# Fetched' line").toBe(true);
    expect(LIST.split("\n").length).toBeGreaterThan(10_000);
  });

  // Only with CHECK_FRESHNESS=1 (vitest.config.ts), so a release checked out later still passes its tests. The list is
  // refreshed monthly by .github/workflows/refresh-domains.yml.
  it.runIf(env.CHECK_FRESHNESS)("come from a list refreshed in the last six months", () => {
    const fetched = /^# Fetched (\d{4}-\d{2}-\d{2})$/m.exec(LIST)![1]!;
    const ageDays = (Date.now() - Date.parse(fetched)) / 86_400_000;
    expect(ageDays, "Run node scripts/update-disposable-domains.mjs").toBeLessThan(183);
  });
});

describe("throwaway email addresses", () => {
  it("include fresh domains whose mail goes to a throwaway service's servers", async () => {
    expect(await isThrowawayEmail("someone@fresh.throwaway-mx.test")).toBe(true);
    expect(await isThrowawayEmail("someone@example.com")).toBe(false);
  });

  it("don't include a listed school or business whose mail all goes to Google, Microsoft and the like", async () => {
    expect(isThrowawayDomain("jesup.k12.ia.us")).toBe(true);
    expect(await isThrowawayEmail("student@jesup.k12.ia.us")).toBe(false);
    // Some of tempy.email's mail goes to its own server (as the fake has it), so it stays refused.
    expect(await isThrowawayEmail("someone@tempy.email")).toBe(true);
    expect(await isThrowawayEmail("someone@mailinator.com")).toBe(true);
  });

  it("don't include your own domain because its mail server has a dynamic-DNS name", async () => {
    expect(await isThrowawayEmail("me@family.selfhosted-mx.test")).toBe(false);
  });

  it("let the address through when the mail-server lookup fails", async () => {
    setMxResolver(async () => {
      throw new Error("DNS is down");
    });
    expect(await isThrowawayEmail("someone@fresh.throwaway-mx.test")).toBe(false);
    expect(await isThrowawayEmail("someone@tempy.email")).toBe(true);
  });

  it("skip the lookup for big real providers", async () => {
    const asked: string[] = [];
    setMxResolver(async (domain) => (asked.push(domain), []));
    expect(await isThrowawayEmail("someone@gmail.com")).toBe(false);
    expect(await isThrowawayEmail("someone@outlook.com")).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe("signing in with a throwaway address", () => {
  it("is refused before any email goes out", async () => {
    const email = `cotton.${uniqueHandle("v")}@tempy.email`;
    const res = await call("/api/auth/request", { method: "POST", json: { email: email.toUpperCase() } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe(THROWAWAY_EMAIL);
    expect(await db().query.loginTokens.findFirst({ where: eq(loginTokens.email, email) })).toBeUndefined();
  });

  it("is refused for a domain that sends its mail to a throwaway service", async () => {
    const res = await call("/api/auth/request", { method: "POST", json: { email: `x@${uniqueHandle("d")}.throwaway-mx.test` } });
    expect(res.status).toBe(400);
  });

  it("works as before for everyone else", async () => {
    const res = await call("/api/auth/request", { method: "POST", json: { email: `${uniqueHandle("real")}@example.com` } });
    expect(res.status).toBe(200);
    expect(env.DEV_MODE).toBe("1");
  });
});

describe("inviting a throwaway address", () => {
  async function owner() {
    const cookie = await signIn(`${uniqueHandle("own")}@example.com`);
    const res = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("pg") } });
    return { cookie, page: (await res.json()) as PageView };
  }

  it("is refused, to help or to take over the page", async () => {
    const o = await owner();
    const help = await call("/api/page/people", { method: "POST", cookie: o.cookie, json: { email: "helper@tempy.email", role: "editor" } });
    expect(help.status).toBe(400);
    expect(((await help.json()) as { message: string }).message).toBe(THROWAWAY_INVITE);
    const handover = await call("/api/page/handover", { method: "POST", cookie: o.cookie, json: { email: "new.owner@mailinator.com" } });
    expect(handover.status).toBe(400);
    expect(((await handover.json()) as { message: string }).message).toBe(THROWAWAY_INVITE);
  });
});

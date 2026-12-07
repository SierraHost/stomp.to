import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { setDnsLookup } from "../../src/worker/services/dns";
import { pageForHost, runDomainJobs } from "../../src/worker/services/domains";
import { setHostnamesFetch } from "../../src/worker/services/hostnames";
import { createPage, getPageById } from "../../src/worker/services/pages";
import { DOMAIN_VARS, fakeCloudflare, type FakeCloudflare, offlineCloudflareFetch } from "../fixtures/cloudflare";
import { fakeDns } from "../fixtures/dns";
import { giveAgency, giveDomainPlan, givePro } from "../fixtures/plans";
import { db, makeUser, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

const DAY = 86_400_000;
const ORIGIN = "https://stomp.test";

let fake: FakeCloudflare;
beforeEach(async () => {
  fake = fakeCloudflare();
  setHostnamesFetch(fake.fetch);
  // The job reads every domain: each test starts with only its own.
  await env.DB.exec("DELETE FROM page_domains");
});
afterEach(() => {
  setHostnamesFetch(offlineCloudflareFetch);
  setDnsLookup(fakeDns());
  vi.restoreAllMocks();
});

/**
 * A page with an owner, an admin and an editor, and a domain (`status`) that Cloudflare has as active. Its owner's
 * Agency has ended unless `covered`: so nothing covers its domain.
 */
async function domainPage(o: { status?: "live" | "pending"; covered?: boolean; createdAt?: number; noCfId?: boolean } = {}) {
  const [ownerEmail, adminEmail, editorEmail] = ["own", "adm", "edi"].map((p) => `${uniqueHandle(p)}@example.com`);
  const [owner, admin, editor] = await Promise.all([makeUser(ownerEmail), makeUser(adminEmail), makeUser(editorEmail)]);
  const page = await createPage(db(), owner, uniqueHandle("dj"));
  for (const [userId, role] of [[admin, "admin"], [editor, "editor"]] as const) {
    await env.DB.prepare("INSERT INTO page_members (page_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)").bind(page.id, userId, role, owner, Date.now()).run();
  }
  await giveAgency(owner, o.covered ? {} : { status: "canceled" });
  const hostname = `links.${uniqueHandle("client")}.org`;
  const cfId = fake.add(hostname);
  fake.activate(hostname);
  const status = o.status ?? "live";
  await env.DB.prepare("INSERT INTO page_domains (page_id, hostname, token, cf_id, status, created_by, created_at, checked_at, live_at) VALUES (?, ?, 'abcdefghij', ?, ?, ?, ?, ?, ?)")
    .bind(page.id, hostname, o.noCfId ? null : cfId, status, owner, o.createdAt ?? Date.now(), Date.now() - DAY, status === "live" ? Date.now() : null)
    .run();
  return { page, owner, hostname, ownerEmail, adminEmail, editorEmail };
}

/** The job with mail on, at `now`, with custom domains on (and `extra`). */
function run(now: number, extra: Partial<Env> = {}) {
  const { sent, mailer } = fakeMailer();
  return { sent, done: runDomainJobs(liveEnv(mailer, { ...DOMAIN_VARS, ...extra }), now, ORIGIN) };
}
const rowOf = (pageId: string) => env.DB.prepare("SELECT * FROM page_domains WHERE page_id = ?").bind(pageId).first<{ status: string; grace_started_at: number | null; warned_at: number | null; problem: string | null }>();

describe("the daily custom domains job", () => {
  it("starts 30 days' grace when a page loses what covers its domain, telling its owner and admins", async () => {
    const d = await domainPage();
    const now = Date.now();
    const first = run(now);
    expect(await first.done).toMatchObject({ graced: 1 });
    expect(first.sent.map((m) => m.to).sort()).toEqual([d.adminEmail, d.ownerEmail].sort());
    expect(first.sent.map((m) => m.to)).not.toContain(d.editorEmail);
    const date = new Date(now + 30 * DAY).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    expect(first.sent[0]!.subject).toBe(`${d.hostname} stops working on ${date}`);
    expect(String(first.sent[0]!.text)).toContain(`${d.hostname} shows @${d.page.handle}'s page until ${date}.`);
    expect(String(first.sent[0]!.text)).toContain(`the page stays at stomp.test/${d.page.handle}`);
    expect(String(first.sent[0]!.text)).toContain(`${ORIGIN}/edit/settings/domain`);
    // It still works meanwhile.
    expect((await pageForHost(env, d.hostname))?.live).toBe(true);

    // The same day again: nothing new. Day 23: one warning, once.
    const again = run(now + 1000);
    await again.done;
    expect(again.sent).toHaveLength(0);
    const warned = run(now + 23 * DAY);
    expect(await warned.done).toMatchObject({ warned: 1 });
    expect(warned.sent.map((m) => m.subject)).toEqual([`${d.hostname} stops working in 7 days`, `${d.hostname} stops working in 7 days`]);
    const twice = run(now + 23 * DAY + 1000);
    await twice.done;
    expect(twice.sent).toHaveLength(0);

    // Day 30: gone at Cloudflare and here, and the page's address is its own again.
    const end = run(now + 30 * DAY);
    expect(await end.done).toMatchObject({ stopped: 1 });
    expect(end.sent).toHaveLength(0);
    expect(fake.hostnames.size).toBe(0);
    expect(await rowOf(d.page.id)).toBeNull();
    expect((await getPageById(db(), d.page.id)).domain).toBeNull();
  });

  it("clears the grace when the page is covered again, by Agency, Pro or a domain plan", async () => {
    const d = await domainPage();
    const now = Date.now();
    await run(now).done;
    await giveAgency(d.owner);
    expect(await run(now + 10 * DAY).done).toMatchObject({ cleared: 1 });
    expect(await rowOf(d.page.id)).toMatchObject({ grace_started_at: null, warned_at: null });
    expect(await run(now + 31 * DAY).done).toMatchObject({ stopped: 0 });
    expect(fake.hostnames.size).toBe(1);

    const p = await domainPage();
    await giveDomainPlan(p.page.id);
    expect(await run(now).done).toMatchObject({ graced: 0 });

    const q = await domainPage();
    expect(await run(now).done).toMatchObject({ graced: 1 });
    await givePro(q.page.id);
    expect(await run(now + DAY).done).toMatchObject({ cleared: 1 });
    expect(await rowOf(q.page.id)).toMatchObject({ grace_started_at: null });
  });

  it("starts the grace when a page's Pro ends, unless Agency or a domain plan still covers it", async () => {
    const now = Date.now();
    // Pro on, or in its days of grace for a late renewal: covered.
    const on = await domainPage();
    await givePro(on.page.id);
    const late = await domainPage();
    await givePro(late.page.id, { periodEnd: now - DAY });
    expect(await run(now).done).toMatchObject({ graced: 0 });

    // Pro ended, and nothing else covers the domain: its 30 days start, and the email says what would keep it.
    await env.DB.exec("DELETE FROM page_domains");
    const ended = await domainPage();
    await givePro(ended.page.id, { status: "canceled" });
    const job = run(now);
    expect(await job.done).toMatchObject({ graced: 1 });
    const text = String(job.sent[0]!.text);
    expect(text).toContain(`A custom domain comes with Pro, Agency or a domain plan, and @${ended.page.handle} has none of them now.`);
    expect(text).toContain("To keep the domain, get Pro or a domain plan in Settings, or make the page a client page of an Agency account again.");
    // Where the site sells only Pro, the email names only Pro.
    await env.DB.exec("DELETE FROM page_domains");
    const solo = await domainPage();
    await givePro(solo.page.id, { status: "canceled" });
    const proOnly = run(now, { STRIPE_AGENCY_PRICE_ID: "", STRIPE_DOMAIN_PRICE_ID: "" });
    expect(await proOnly.done).toMatchObject({ graced: 1 });
    expect(String(proOnly.sent[0]!.text)).toContain(`A custom domain comes with Pro, and @${solo.page.handle}'s has ended.`);
    expect(String(proOnly.sent[0]!.text)).toContain("To keep the domain, get Pro again in Settings.");

    // Pro ended, but a domain plan bought before it, or an Agency account, still covers the domain.
    await env.DB.exec("DELETE FROM page_domains");
    const withPlan = await domainPage();
    await givePro(withPlan.page.id, { status: "canceled" });
    await giveDomainPlan(withPlan.page.id);
    const withAgency = await domainPage({ covered: true });
    await givePro(withAgency.page.id, { status: "canceled" });
    expect(await run(now).done).toMatchObject({ graced: 0 });
  });

  it("keeps a domain for tomorrow when Cloudflare doesn't answer at the end", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const d = await domainPage();
    const now = Date.now();
    await run(now).done;
    fake.down = true;
    expect(await run(now + 30 * DAY).done).toMatchObject({ stopped: 0, failed: 1 });
    expect(await rowOf(d.page.id)).not.toBeNull();
    fake.down = false;
    expect(await run(now + 31 * DAY).done).toMatchObject({ stopped: 1 });
    expect(await rowOf(d.page.id)).toBeNull();
  });

  it("lets go of a domain still pending after 14 days, telling whoever connected it", async () => {
    const d = await domainPage({ status: "pending", covered: true, createdAt: Date.now() - 15 * DAY });
    const job = run(Date.now());
    expect(await job.done).toMatchObject({ expired: 1 });
    expect(job.sent.map((m) => [m.to, m.subject])).toEqual([[d.ownerEmail, `We stopped connecting ${d.hostname}`]]);
    expect(String(job.sent[0]!.text)).toContain("Connect it again any time in Settings → Custom domain.");
    expect(fake.hostnames.size).toBe(0);
    expect(await rowOf(d.page.id)).toBeNull();
  });

  it("lets go of a pending domain whose Cloudflare id was never stored, finding it at Cloudflare by name", async () => {
    const d = await domainPage({ status: "pending", covered: true, createdAt: Date.now() - 15 * DAY, noCfId: true });
    expect(await run(Date.now()).done).toMatchObject({ expired: 1 });
    expect(fake.hostnames.size).toBe(0);
    expect(await rowOf(d.page.id)).toBeNull();
  });

  it("gives a live domain that stopped working 7 days, telling its owner and admins once, then lets it go", async () => {
    // Connected long ago: its age never makes it look like a domain that never connected.
    const d = await domainPage({ covered: true, createdAt: Date.now() - 60 * DAY });
    fake.setStatus(d.hostname, "moved");
    const now = Date.now();
    const first = run(now);
    expect(await first.done).toMatchObject({ failing: 1, expired: 0 });
    const row = await env.DB.prepare("SELECT status, failing_since, live_at, problem FROM page_domains WHERE page_id = ?").bind(d.page.id).first<{ status: string; failing_since: number; live_at: number | null; problem: string }>();
    expect(row).toMatchObject({ status: "pending", failing_since: now, problem: `${d.hostname} stopped working. Check that its CNAME still points to abcdefghij.domains.example.com.` });
    expect(row!.live_at).not.toBeNull();
    expect(first.sent.map((m) => m.to).sort()).toEqual([d.adminEmail, d.ownerEmail].sort());
    expect(first.sent[0]!.subject).toBe(`${d.hostname} stopped working`);
    const date = new Date(now + 7 * DAY).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    expect(String(first.sent[0]!.text)).toContain(`If it isn't working again by ${date}, we'll disconnect it.`);

    // The next day: still there, nothing new sent.
    const next = run(now + DAY);
    expect(await next.done).toMatchObject({ expired: 0, disconnected: 0, failing: 0 });
    expect(next.sent).toHaveLength(0);
    expect(await rowOf(d.page.id)).not.toBeNull();

    // Seven days on: let go, at Cloudflare and here.
    expect(await run(now + 7 * DAY).done).toMatchObject({ disconnected: 1 });
    expect(await rowOf(d.page.id)).toBeNull();
    expect(fake.hostnames.size).toBe(0);
  });

  it("puts a demoted domain back to live once it works again", async () => {
    const d = await domainPage({ covered: true, createdAt: Date.now() - 60 * DAY });
    fake.setStatus(d.hostname, "moved");
    const now = Date.now();
    await run(now).done;
    fake.activate(d.hostname);
    setDnsLookup(fakeDns({ [`CNAME ${d.hostname}`]: ["abcdefghij.domains.example.com"] }));
    await run(now + DAY).done;
    expect(await rowOf(d.page.id)).toMatchObject({ status: "live", problem: null });
    expect(await env.DB.prepare("SELECT failing_since FROM page_domains WHERE page_id = ?").bind(d.page.id).first<{ failing_since: number | null }>()).toEqual({ failing_since: null });
    expect(await run(now + 8 * DAY).done).toMatchObject({ disconnected: 0 });
  });

  it("keeps a domain live while Cloudflare renews its certificate", async () => {
    const d = await domainPage({ covered: true });
    fake.setSsl(d.hostname, "pending_validation");
    const job = run(Date.now());
    expect(await job.done).toMatchObject({ failing: 0, checked: 1 });
    expect(job.sent).toHaveLength(0);
    expect(await rowOf(d.page.id)).toMatchObject({ status: "live" });
  });

  it("checks pending domains, and makes one live once its DNS and Cloudflare agree", async () => {
    const d = await domainPage({ status: "pending", covered: true });
    setDnsLookup(fakeDns({ [`CNAME ${d.hostname}`]: ["abcdefghij.domains.example.com"] }));
    await run(Date.now()).done;
    expect(await rowOf(d.page.id)).toMatchObject({ status: "live", problem: null });
  });

  it("starts no grace for a domain that isn't live yet", async () => {
    const d = await domainPage({ status: "pending" });
    const job = run(Date.now());
    expect(await job.done).toMatchObject({ graced: 0 });
    expect(job.sent).toHaveLength(0);
    expect(await rowOf(d.page.id)).toMatchObject({ grace_started_at: null });
  });

  it("never starts a grace where the site sells none of Pro, Agency and a domain plan", async () => {
    await domainPage();
    expect(await run(Date.now(), { STRIPE_PRO_PRICE_ID: "", STRIPE_AGENCY_PRICE_ID: "", STRIPE_DOMAIN_PRICE_ID: "" }).done).toMatchObject({ graced: 0 });
  });

  it("goes on with the other domains when one fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await domainPage({ covered: true });
    const b = await domainPage({ covered: true });
    // Cloudflare fails for one hostname's read only.
    const failing = [...fake.hostnames.values()].find((h) => h.hostname === a.hostname)!.id;
    setHostnamesFetch(async (input, init) => (String(input).endsWith(`/${failing}`) ? new Response("boom", { status: 500 }) : fake.fetch(input, init)));
    fake.setStatus(b.hostname, "moved");
    const result = await run(Date.now()).done;
    expect(result).toMatchObject({ failed: 1 });
    expect(await rowOf(b.page.id)).toMatchObject({ status: "pending" });
    expect(await rowOf(a.page.id)).toMatchObject({ status: "live" });
  });

  it("is skipped while custom domains are off", async () => {
    expect(await runDomainJobs(env as Env, Date.now(), ORIGIN)).toBe("skipped: custom domains are off");
  });
});

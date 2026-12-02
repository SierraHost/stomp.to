import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { niceScale } from "../../src/worker/render/admin";
import { adminRange, platformStats } from "../../src/worker/services/admin";
import type { PageView } from "../../src/worker/services/pages";
import { call, signIn, uniqueHandle } from "../helpers";

/** The first email in ADMIN_EMAILS (wrangler.jsonc), so this signs in as stomp.to staff. */
const STAFF = env.ADMIN_EMAILS!.split(",")[0]!.trim();
const today = () => new Date().toISOString().slice(0, 10);

async function withPage(email?: string) {
  const cookie = await signIn(email);
  const handle = uniqueHandle();
  const res = await call("/api/page", { method: "POST", cookie, json: { handle } });
  expect(res.status).toBe(200);
  return { cookie, handle, page: (await res.json()) as PageView };
}

describe("/admin dashboard", () => {
  it("sends signed-out visitors to sign in, and comes back to /admin", async () => {
    const res = await call("/admin");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=%2Fadmin");
  });

  it("is an ordinary 404 for anyone else who is signed in", async () => {
    const { cookie } = await withPage();
    const res = await call("/admin", { cookie });
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).toContain("Page not found");
    expect(body).not.toContain("dashboard");
  });

  it("shows staff the platform's numbers, never cached", async () => {
    const owner = await withPage();
    await env.DB.prepare("INSERT INTO daily_stats (page_id, day, block_id, country, views, clicks) VALUES (?, ?, '', 'US', 40, 0)")
      .bind(owner.page.id, today())
      .run();
    const staff = await signIn(STAFF);
    const res = await call("/admin?days=7", { cookie: staff });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.text();
    expect(body).toContain("stomp.to dashboard");
    expect(body).toContain(owner.handle);
    expect(body).toContain("United States");
    expect(body).toMatch(/<a href="\/admin\?days=7" aria-current="page">/);
    expect(body).toMatch(/<meta name="robots" content="noindex, nofollow" ?\/?>/);
  });

  it("matches ADMIN_EMAILS without regard to case", async () => {
    const res = await call("/admin", { cookie: await signIn(STAFF.toUpperCase()) });
    expect(res.status).toBe(200);
  });
});

describe("platformStats", () => {
  it("counts this period against the one before it", async () => {
    const before = await platformStats(env, 7);
    const { page } = await withPage();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO daily_stats (page_id, day, block_id, country, views, clicks) VALUES (?, ?, '', 'DE', 5, 0)").bind(page.id, today()),
      env.DB.prepare("INSERT INTO daily_stats (page_id, day, block_id, country, views, clicks) VALUES (?, ?, 'b1', 'DE', 0, 3)").bind(page.id, today()),
      env.DB.prepare("INSERT INTO daily_stats (page_id, day, block_id, country, views, clicks) VALUES (?, ?, '', 'DE', 9, 0)").bind(page.id, old),
      // A QR scan is also counted as a normal view, so its own row isn't a page view.
      env.DB.prepare("INSERT INTO daily_stats (page_id, day, block_id, country, views, clicks) VALUES (?, ?, 'qr', 'DE', 2, 0)").bind(page.id, today()),
      // Two edits today count as one edited page.
      env.DB.prepare("INSERT INTO page_activity (id, page_id, user_id, action, at) VALUES (?, ?, 'u', 'Edited a link', ?)").bind(crypto.randomUUID(), page.id, Date.now()),
      env.DB.prepare("INSERT INTO page_activity (id, page_id, user_id, action, at) VALUES (?, ?, 'u', 'Edited a link', ?)").bind(crypto.randomUUID(), page.id, Date.now()),
    ]);
    const after = await platformStats(env, 7);
    expect(after.totals.pages).toBe(before.totals.pages + 1);
    expect(after.range.pages.now).toBe(before.range.pages.now + 1);
    expect(after.range.accounts.now).toBe(before.range.accounts.now + 1);
    expect(after.range.views.now).toBe(before.range.views.now + 5);
    expect(after.range.views.before).toBe(before.range.views.before + 9);
    expect(after.range.clicks.now).toBe(before.range.clicks.now + 3);
    expect(after.range.viewedPages.now).toBe(before.range.viewedPages.now + 1);
    expect(after.totals.signedIn30).toBeGreaterThanOrEqual(1);
    expect(after.range.edited.now).toBe(before.range.edited.now + 1);
    expect(after.dayList).toHaveLength(7);
    expect(after.dayList.at(-1)).toBe(today());
    const todayRow = after.daily.at(-1)!;
    expect(todayRow.views).toBe(before.daily.at(-1)!.views + 5);
    expect(todayRow.pages).toBe(before.daily.at(-1)!.pages + 1);
    expect(after.newestPages[0]?.handle).toBe(page.handle);
    expect(after.newestPages[0]?.views).toBe(14);
    expect(after.countries.find((c) => c.country === "DE")?.views).toBe((before.countries.find((c) => c.country === "DE")?.views ?? 0) + 5);
    expect(after.health.aiToday.map((a) => a.key)).toContain("ai:build");
  });

  it("accepts only the offered ranges", () => {
    expect(adminRange("7")).toBe(7);
    expect(adminRange("90")).toBe(90);
    expect(adminRange("365")).toBe(30);
    expect(adminRange(undefined)).toBe(30);
  });

  it("picks clean axis steps", () => {
    expect(niceScale(0)).toEqual({ top: 4, step: 1 });
    expect(niceScale(3)).toEqual({ top: 3, step: 1 });
    expect(niceScale(37)).toEqual({ top: 40, step: 10 });
    expect(niceScale(1234)).toEqual({ top: 1500, step: 500 });
  });
});

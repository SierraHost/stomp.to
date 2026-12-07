import { describe, expect, it } from "vitest";
import { aiPhotosLeft } from "../../src/worker/services/aiPhoto";
import { createPage } from "../../src/worker/services/pages";
import { DEFAULT_LIMITS } from "../../src/worker/services/plans";
import { CAPS, minuteWindow, pruneMinuteWindows, takePageUsage, takeUsageCount, today, usageToday } from "../../src/worker/services/usage";
import { newId } from "../../src/worker/db/client";
import { env } from "cloudflare:test";
import { db, makeUser, uniqueHandle } from "../helpers";

describe("per-page caps, counted for the owner too", () => {
  it("stops at the page's cap, and at the owner's across every page they own", async () => {
    const owner = await makeUser();
    const one = await createPage(db(), owner, uniqueHandle("cap"));
    const two = await createPage(db(), owner, uniqueHandle("cap"));
    const take = (pageId: string) => takePageUsage(db(), "test-cap", pageId, 2, 3);
    expect(await take(one.id)).toEqual({ keys: [`test-cap:${one.id}`, `test-cap:owner:${owner}`] });
    expect(await take(one.id)).toHaveProperty("keys");
    expect(await take(one.id)).toEqual({ full: "page" });
    expect(await take(two.id)).toHaveProperty("keys");
    expect(await take(two.id)).toEqual({ full: "owner" });
    // The page's use is given back when the owner's cap is full.
    expect(await usageToday(db(), `test-cap:${two.id}`)).toBe(1);
    expect(await usageToday(db(), `test-cap:owner:${owner}`)).toBe(3);
  });

  it("caps AI photos for each page and for its owner's pages together", async () => {
    expect(CAPS.aiPhotosPerUser).toBe(2 * CAPS.aiPhotosPerPage);
    expect(CAPS.productUploadsPerUser).toBe(2 * CAPS.productUploadsPerPage);
    expect(CAPS.freeClaimsPerUser).toBe(2 * CAPS.freeClaimsPerPage);
    const owner = await makeUser();
    const pages = [await createPage(db(), owner, uniqueHandle("ph")), await createPage(db(), owner, uniqueHandle("ph")), await createPage(db(), owner, uniqueHandle("ph"))];
    for (const p of pages.slice(0, 2)) for (let i = 0; i < CAPS.aiPhotosPerPage; i++) expect(await takePageUsage(db(), "ai:photo", p.id, CAPS.aiPhotosPerPage, CAPS.aiPhotosPerUser)).toHaveProperty("keys");
    expect(await aiPhotosLeft(db(), pages[2]!.id)).toBe(0);
    expect(await takePageUsage(db(), "ai:photo", pages[2]!.id, CAPS.aiPhotosPerPage, CAPS.aiPhotosPerUser)).toEqual({ full: "owner" });
  });
});

describe("business card caps", () => {
  it("has the daily caps for swaps, swap emails and scans, and the plans' contacts a page", () => {
    expect(CAPS).toMatchObject({ swapsPerPage: 200, swapEmailsPerPage: 10, swapEmailsTotal: 300, scansPerUser: 40, scansTotal: 300 });
    // Contacts a page keeps is a plan limit now (services/plans.ts), the same by default.
    expect(DEFAULT_LIMITS.free.contacts).toBe(10_000);
  });
});

describe("counts in a window", () => {
  it("say the new count, or null once the limit is reached", async () => {
    const key = `count:${newId()}`;
    expect(await takeUsageCount(db(), key, 2)).toBe(1);
    expect(await takeUsageCount(db(), key, 2)).toBe(2);
    expect(await takeUsageCount(db(), key, 2)).toBeNull();
    expect(await usageToday(db(), key)).toBe(2);
  });

  it("keep a minute's count apart from the day's", async () => {
    const key = `count:${newId()}`;
    expect(minuteWindow(Date.UTC(2026, 11, 6, 10, 0, 59, 900))).toBe("m:2026-12-06T10:00");
    expect(await takeUsageCount(db(), key, 5, "m:2026-12-06T10:00")).toBe(1);
    expect(await takeUsageCount(db(), key, 5, "m:2026-12-06T10:00")).toBe(2);
    expect(await takeUsageCount(db(), key, 5)).toBe(1);
    expect(await usageToday(db(), key)).toBe(1);
  });

  it("drop old minute counts and nothing else", async () => {
    const key = `prune:${newId()}`;
    const now = Date.now();
    const hourAgo = minuteWindow(now - 3_600_000);
    const thisMinute = minuteWindow(now);
    for (const day of [hourAgo, thisMinute, today(), "lock"]) {
      await env.DB.prepare("INSERT INTO usage_counters (key, day, count) VALUES (?, ?, 1)").bind(key, day).run();
    }
    await pruneMinuteWindows(db(), now);
    const left = (await env.DB.prepare("SELECT day FROM usage_counters WHERE key = ? ORDER BY day").bind(key).all<{ day: string }>()).results.map((r) => r.day);
    expect(left.sort()).toEqual([thisMinute, today(), "lock"].sort());
  });
});

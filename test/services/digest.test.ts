import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { pages, users, weeklySummaries } from "../../src/worker/db/schema";
import type { Env } from "../../src/worker/env";
import type { AiLike } from "../../src/worker/services/ai";
import { latestSummary, plainSummary, runWeeklyDigest, setDigest, unsubscribeDigest, WEEKLY_CRON, weekStart } from "../../src/worker/services/digest";
import wranglerConfig from "../../wrangler.jsonc?raw";
import * as svc from "../../src/worker/services/pages";
import { recordClick, recordView } from "../../src/worker/services/stats";
import { makeUser, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

const db = () => getDb(env.DB);

async function activePage(views = 3) {
  const email = `${uniqueHandle("d")}@example.com`;
  const userId = await makeUser(email);
  let page = await svc.createPage(db(), userId, uniqueHandle("dg"));
  page = await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example/" }, "top");
  for (let i = 0; i < views; i++) await recordView(db(), page.id, "US");
  await recordClick(db(), page.id, page.blocks[0]!.id, "US");
  return { userId, email, page };
}

const ai = (response: string): AiLike => ({ run: async () => ({ response }) });

describe("weekStart", () => {
  it("is the Monday before the current week", () => {
    expect(weekStart(new Date("2026-11-23T15:00:00Z"))).toBe("2026-11-16"); // a Monday
    expect(weekStart(new Date("2026-11-29T23:00:00Z"))).toBe("2026-11-16"); // the Sunday after
  });
});

describe("plainSummary", () => {
  it("states views, clicks, the change and the top link", () => {
    const text = plainSummary({ name: "Maya", handle: "maya", views: 120, clicks: 30, previousViews: 80, previousClicks: 10, lastYearViews: 0, lastYearClicks: 0, topLinks: [{ label: "Shop", clicks: 21 }], topCountries: [], contacts: 0 });
    expect(text).toBe('Your page had 120 views and 30 clicks this week. That\'s up from 80 views the week before. Your top link was "Shop" with 21 clicks.');
  });

  it("counts the week's new contacts when there are some", () => {
    const text = plainSummary({ name: "Maya", handle: "maya", views: 10, clicks: 2, previousViews: 0, previousClicks: 0, lastYearViews: 0, lastYearClicks: 0, topLinks: [], topCountries: [], contacts: 3 });
    expect(text).toContain("You got 3 new contacts.");
  });

  it("compares to the same week last year when there are numbers for it", () => {
    const text = plainSummary({ name: "Maya", handle: "maya", views: 120, clicks: 30, previousViews: 0, previousClicks: 0, lastYearViews: 45, lastYearClicks: 9, topLinks: [], topCountries: [], contacts: 0 });
    expect(text).toContain("The same week last year it had 45 views.");
  });
});

describe("runWeeklyDigest", () => {
  it("stores an AI summary and emails it with one-click unsubscribe, once per week", async () => {
    const { email, page, userId } = await activePage();
    const { sent, mailer } = fakeMailer();
    const e = liveEnv(mailer, { AI: ai("Views held steady and Shop got every click. Put a second link under it.") as unknown as Ai });
    const now = new Date();
    await runWeeklyDigest(e, now, "https://stomp.test");
    const mine = sent.filter((m) => m.to === email);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.from).toEqual({ name: "stomp.to", email: "hello@example.com" });
    expect(mine[0]!.subject).toBe("Your stomp.to week: 3 views, 1 click");
    expect(mine[0]!.text).toContain("Shop got every click");
    // The stats link goes through a click link (services/emailLog.ts).
    expect(decodeURIComponent(mine[0]!.text!)).toMatch(new RegExp(`Full stats: https://stomp.test/mail/c/\\w+\\?u=/stats\\?page=${page.handle}`));
    const unsubscribe = mine[0]!.headers!["List-Unsubscribe"]!;
    expect(unsubscribe).toMatch(/^<https:\/\/stomp\.test\/digest\/off\?u=.+&t=.+>$/);
    expect(mine[0]!.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect((await latestSummary(db(), page.id))?.text).toContain("Shop got every click");

    await runWeeklyDigest(e, now, "https://stomp.test");
    expect(sent.filter((m) => m.to === email)).toHaveLength(1);

    const link = new URL(unsubscribe.slice(1, -1));
    await expect(unsubscribeDigest(db(), userId, "wrong")).rejects.toMatchObject({ code: "invalid_token" });
    await unsubscribeDigest(db(), link.searchParams.get("u")!, link.searchParams.get("t")!);
    expect((await db().query.users.findFirst({ where: eq(users.id, userId) }))?.digestOptOut).toBe(true);
  });

  it("sends an owner of several pages one email per page, naming it, and follows a page to its new owner", async () => {
    const { email, page, userId } = await activePage();
    let second = await svc.createPage(db(), userId, uniqueHandle("dg"));
    second = await svc.addBlock(db(), second.id, { type: "link", title: "Tour", url: "https://tour.example/" }, "top");
    for (let i = 0; i < 5; i++) await recordView(db(), second.id, "US");
    const { sent, mailer } = fakeMailer();
    await runWeeklyDigest(liveEnv(mailer, { AI: undefined } as Partial<Env>), new Date(), "https://stomp.test");
    const mine = sent.filter((m) => m.to === email).map((m) => m.subject).sort();
    expect(mine).toEqual([`Your week on stomp.test/${page.handle}: 3 views, 1 click`, `Your week on stomp.test/${second.handle}: 5 views, 0 clicks`].sort());
    expect(decodeURIComponent(sent.find((m) => m.subject.includes(second.handle))!.text!)).toContain(`u=/stats?page=${second.handle}`);

    // Once the second page has changed hands, its email goes to its new owner (whose only page it is).
    const newEmail = `${uniqueHandle("n")}@example.com`;
    await db().update(pages).set({ userId: await makeUser(newEmail) }).where(eq(pages.id, second.id));
    await db().delete(weeklySummaries).where(eq(weeklySummaries.pageId, second.id));
    const next = fakeMailer();
    await runWeeklyDigest(liveEnv(next.mailer, { AI: undefined } as Partial<Env>), new Date(), "https://stomp.test");
    expect(next.sent.filter((m) => m.to === newEmail).map((m) => m.subject)).toEqual(["Your stomp.to week: 5 views, 0 clicks"]);
    expect(next.sent.filter((m) => m.to === email)).toHaveLength(0);
  });

  it("falls back to the plain summary without AI, and skips the email for owners who opted out", async () => {
    const { email, page, userId } = await activePage(2);
    await setDigest(db(), userId, false);
    const { sent, mailer } = fakeMailer();
    await runWeeklyDigest(liveEnv(mailer, { AI: undefined } as Partial<Env>), new Date(), "https://stomp.test");
    expect(sent.filter((m) => m.to === email)).toHaveLength(0);
    expect((await latestSummary(db(), page.id))?.text).toMatch(/^Your page had 2 views and 1 click this week\./);
  });
});

describe("the weekly schedule", () => {
  // Cloudflare counts weekdays from 1 = Sunday, so "* * 1" ran the "Monday" summaries on Sundays, a day early,
  // and summed the week before last. A day name can't be read two ways.
  it("runs on Monday by name, and wrangler.jsonc schedules exactly that", () => {
    expect(WEEKLY_CRON.split(" ")[4]).toBe("MON");
    expect(wranglerConfig).toContain(`"${WEEKLY_CRON}"`);
  });
});

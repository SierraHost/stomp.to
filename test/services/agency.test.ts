import { createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { platformBilling } from "../../src/worker/billing";
import { newId } from "../../src/worker/db/client";
import worker from "../../src/worker/index";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { AGENCY_CRON, runAgencyBilling, todaysTurn } from "../../src/worker/services/agency";
import { clientPagesOf, countClientPages } from "../../src/worker/services/members";
import { giveAgency } from "../fixtures/plans";
import { fakeStripe, type FakeStripe, offlineStripeFetch, postWebhook, stripeEvent } from "../fixtures/stripe";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  vi.restoreAllMocks();
});

const quantityChanges = () => fake.requests.filter((r) => r.method === "POST" && r.path.startsWith("/v1/subscription_items/"));

const svcPage = async (userId: string) => (await import("../../src/worker/services/pages")).createPage(db(), userId, uniqueHandle("pool"));

/** `n` pages the account owns, written straight to the database. */
async function ownPages(userId: string, n: number): Promise<string[]> {
  const stmt = env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, '', '{}', 1, 1)");
  const ids = Array.from({ length: n }, () => newId());
  if (n) await env.DB.batch(ids.map((id) => stmt.bind(id, userId, uniqueHandle("cl"))));
  return ids;
}

/** An account that bought Agency through Stripe, billed for `billed`, with `pages` client pages now. */
async function agency(billed: number, pages: number) {
  const userId = await makeUser();
  const { url } = await platformBilling(env).startAgencyCheckout({ userId, origin: ORIGIN, clients: billed });
  const done = fake.completeSubscription(new URL(url).pathname.split("/").pop()!);
  expect((await postWebhook("platform", stripeEvent("checkout.session.completed", structuredClone(done.session)))).status).toBe(200);
  await ownPages(userId, pages);
  return { userId, subscription: done.subscription, item: done.subscription.items.data[0].id as string };
}

/** env with DB counting the statements it prepares (one per query, batches included). */
function counting(): { env: typeof env; queries: () => number } {
  let n = 0;
  const DB = new Proxy(env.DB, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === "prepare") return (...args: unknown[]) => (n++, (target.prepare as (...a: unknown[]) => unknown)(...args));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { env: { ...env, DB }, queries: () => n };
}

describe("the daily Agency job", () => {
  // First in the file, so no other test's accounts are billed yet.
  it("counts many accounts' client pages in a few grouped reads, the same as one by one", async () => {
    const accounts = await Promise.all(Array.from({ length: 120 }, () => makeUser()));
    const helped = (await svcPage(await makeUser())).id;
    for (const [i, userId] of accounts.entries()) {
      const owned = await ownPages(userId, i % 4);
      const member = (pageId: string) => env.DB.prepare("INSERT INTO page_members (page_id, user_id, role, added_by, added_at) VALUES (?, ?, 'editor', ?, 1)").bind(pageId, userId, userId).run();
      // Some help run a page too, and some have a stray member row on a page they own (counted once).
      if (i % 3 === 0) await member(helped);
      if (i % 4 === 1) await member(owned[0]!);
      const expected = (await clientPagesOf(db(), userId)).length;
      await giveAgency(userId, { billedClients: Math.max(1, expected) });
    }
    const counts = await countClientPages(db(), accounts);
    for (const userId of accounts) expect(counts.get(userId) ?? 0, userId).toBe((await clientPagesOf(db(), userId)).length);
    const c = counting();
    expect(await runAgencyBilling(c.env)).toBe("0 updated, 120 unchanged, 0 skipped, 0 failed");
    expect(c.queries()).toBeLessThan(10);
    expect(fake.requests).toHaveLength(0);
  });

  it("takes turns past a run's share, starting further along each day", () => {
    const list = Array.from({ length: 5 }, (_, i) => i);
    expect(todaysTurn(list, 0, 10)).toEqual(list);
    const day = 86_400_000;
    expect(todaysTurn(list, 0, 2)).toEqual([0, 1, 2, 3, 4]);
    expect(todaysTurn(list, day, 2)).toEqual([2, 3, 4, 0, 1]);
    expect(todaysTurn(list, 2 * day, 2)).toEqual([4, 0, 1, 2, 3]);
  });

  it("bills each account for its client pages, once a day", async () => {
    const a = await agency(10, 12);
    expect(await runAgencyBilling(env)).toMatch(/^1 updated, \d+ unchanged, 0 skipped, 0 failed$/);
    expect(quantityChanges()).toHaveLength(1);
    expect(fake.subscriptions.get(a.subscription.id)!.items.data[0].quantity).toBe(12);
    expect(await platformBilling(env).agencyStatus(a.userId)).toMatchObject({ billedClients: 12 });

    expect(await runAgencyBilling(env)).toMatch(/^0 updated, \d+ unchanged, 0 skipped, 0 failed$/);
    expect(quantityChanges()).toHaveLength(1);
  });

  it("goes on when Stripe fails for one account, and logs no Stripe ids", async () => {
    const failing = await agency(2, 5);
    const fine = await agency(2, 7);
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    const real = fake.fetch;
    setStripeFetch(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === `/v1/subscription_items/${failing.item}`) return Response.json({ error: { type: "api_error", message: `Something broke for ${failing.item}` } }, { status: 500 });
      return real(input, init);
    });
    expect(await runAgencyBilling(env)).toMatch(/^1 updated, \d+ unchanged, 0 skipped, 1 failed$/);
    expect(fake.subscriptions.get(fine.subscription.id)!.items.data[0].quantity).toBe(7);
    expect(fake.subscriptions.get(failing.subscription.id)!.items.data[0].quantity).toBe(2);
    expect(lines.some((l) => l.includes("Agency client count failed for one account"))).toBe(true);
    expect(lines.join("\n")).not.toMatch(/\b(sub|cus|si)_[A-Za-z0-9]/);
  });

  it("leaves plans that aren't on alone", async () => {
    // Earlier tests' accounts are still billed here (one has a failed count), so only this account's requests count.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ended = await makeUser();
    await giveAgency(ended, { status: "canceled", subscriptionId: `sub_ended_${ended}` });
    await ownPages(ended, 4);
    await runAgencyBilling(env);
    expect(fake.requests.filter((r) => r.path.includes(`sub_ended_${ended}`))).toEqual([]);
    expect(await platformBilling(env).agencyStatus(ended)).toMatchObject({ billedClients: 1 });
  });

  it("runs on its own daily trigger, not with the housekeeping", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(AGENCY_CRON).toBe("37 4 * * *");
    await worker.scheduled!(createScheduledController({ cron: "17 4 * * *" }), env);
    expect(log.mock.calls.some((c) => c[0] === "Agency client counts")).toBe(false);
    await worker.scheduled!(createScheduledController({ cron: AGENCY_CRON }), env);
    expect(log.mock.calls.some((c) => c[0] === "Agency client counts" && /updated/.test(String(c[1])))).toBe(true);
    expect(log.mock.calls.some((c) => c[0] === "Expired sessions cleaned up")).toBe(true);
  });
});

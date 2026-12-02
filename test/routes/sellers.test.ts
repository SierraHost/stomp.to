import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { statusOf } from "../../src/worker/payments/stripe";
import type { PageView } from "../../src/worker/services/pages";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { call, ORIGIN, signIn, uniqueHandle } from "../helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
  setStoreEnabledForTests(true);
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(false);
});

async function owner(displayName = "Rae Bakes") {
  const email = `${uniqueHandle("own")}@example.com`;
  const cookie = await signIn(email);
  const res = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("sell") } });
  const page = (await res.json()) as PageView;
  expect((await call("/api/page/profile", { method: "PATCH", cookie, json: { displayName } })).status).toBe(200);
  return { cookie, email, page };
}

/** Invites someone and accepts as them, as people.test.ts does. */
async function helper(ownerCookie: string, role: "editor" | "admin") {
  const email = `${uniqueHandle("help")}@example.com`;
  const res = await call("/api/page/people", { method: "POST", cookie: ownerCookie, json: { email, role } });
  const token = new URL(((await res.json()) as { devLink: string }).devLink).searchParams.get("t")!;
  const cookie = await signIn(email);
  const accept = await call("/invite", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
  expect(accept.status).toBe(302);
  return `${cookie}; ${(accept.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0]}`;
}

/**
 * The page's Stripe status (the store's settings, Pro and the sales-tax warning, also in this answer, are tested in
 * storeSettings.test.ts and pro.test.ts).
 */
const status = async (cookie: string) => {
  const res = await call("/api/page/store", { cookie });
  expect(res.status).toBe(200);
  const { settings, pro, taxProblem, pricing, ...rest } = (await res.json()) as Record<string, unknown>;
  // What selling costs on the test deployment (vitest.config.ts): 4%, or Pro at $15.
  expect(pricing).toEqual({ feePercent: 4, pro: { monthlyUsd: 15 } });
  expect(settings).toMatchObject({ policyText: expect.any(String) });
  // These pages never buy Pro (pro.test.ts covers it) or turn on sales tax.
  expect(pro).toEqual({ active: false, status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false });
  expect(taxProblem).toBeNull();
  return rest;
};
const connect = (cookie: string) => call("/api/page/store/connect", { method: "POST", cookie });
const disconnect = (cookie: string) => call("/api/page/store/disconnect", { method: "POST", cookie });

const accountCreates = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/accounts");
const accountReads = () => fake.requests.filter((r) => r.method === "GET" && r.path.startsWith("/v1/accounts/"));
const row = (pageId: string) => env.DB.prepare("SELECT account_id, can_sell, details_submitted FROM stripe_accounts WHERE page_id = ?").bind(pageId).first<{ account_id: string; can_sell: number; details_submitted: number }>();
/** A minute goes by: the stored status is due for a fresh look at Stripe. */
const aMinuteLater = (pageId: string) => env.DB.prepare("UPDATE stripe_accounts SET updated_at = ? WHERE page_id = ?").bind(Date.now() - 61_000, pageId).run();

const NOT_CONNECTED = { ready: true, connected: false, canSell: false, detailsSubmitted: false };

describe("connecting Stripe", () => {
  it("the owner gets Stripe's onboarding link; the page's account is made once (US, card payments, Stripe takes fees and losses, full Dashboard)", async () => {
    const o = await owner();
    expect(await status(o.cookie)).toEqual(NOT_CONNECTED);

    const res = await connect(o.cookie);
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const [create] = accountCreates();
    expect(accountCreates()).toHaveLength(1);
    expect(create!.account).toBeNull();
    expect(create!.body).toMatchObject({
      country: "US",
      email: o.email,
      business_profile: { name: "Rae Bakes" },
      controller: { fees: { payer: "account" }, losses: { payments: "stripe" }, stripe_dashboard: { type: "full" }, requirement_collection: "stripe" },
      capabilities: { card_payments: { requested: "true" }, transfers: { requested: "true" } },
      default_currency: "usd",
      metadata: { page_id: o.page.id },
    });
    const accountId = fake.accounts.keys().next().value!;
    expect(fake.accountLinks).toHaveLength(1);
    expect(fake.accountLinks[0]).toMatchObject({
      account: accountId,
      url,
      type: "account_onboarding",
      refresh_url: `${ORIGIN}/edit/settings/selling?stripe=refresh`,
      return_url: `${ORIGIN}/edit/settings/selling?stripe=return`,
    });
    expect(await row(o.page.id)).toMatchObject({ account_id: accountId, can_sell: 0 });
    expect(await status(o.cookie)).toEqual({ ready: true, connected: true, canSell: false, detailsSubmitted: false });

    // Coming back to finish later (or from refresh_url): a new link for the same account.
    expect((await connect(o.cookie)).status).toBe(200);
    expect(accountCreates()).toHaveLength(1);
    expect(fake.accountLinks.map((l) => l.account)).toEqual([accountId, accountId]);
  });

  it("makes one account when Connect is tapped twice at once, and both taps get a link for it", async () => {
    const o = await owner();
    // Hold the first account create until the second arrives, so both taps really race (neither sees a stored account).
    let arrived = 0;
    let bothIn!: () => void;
    const gate = new Promise<void>((resolve) => (bothIn = resolve));
    setStripeFetch(async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST" && new URL(request.url).pathname === "/v1/accounts") {
        if (++arrived === 2) bothIn();
        await gate;
      }
      return fake.fetch(request);
    });

    const [a, b] = await Promise.all([connect(o.cookie), connect(o.cookie)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(accountCreates()).toHaveLength(2);
    expect(new Set(accountCreates().map((r) => r.idempotencyKey)).size).toBe(1);
    expect(fake.accounts.size).toBe(1);
    const accountId = fake.accounts.keys().next().value!;
    expect(fake.accountLinks.map((l) => l.account)).toEqual([accountId, accountId]);
    expect(await row(o.page.id)).toMatchObject({ account_id: accountId });
  });

  it("falls back to the handle when the page has no name yet", async () => {
    const o = await owner("");
    expect((await connect(o.cookie)).status).toBe(200);
    expect(accountCreates()[0]!.body.business_profile.name).toBe(o.page.handle);
  });

  it("says so in plain words when Stripe isn't answering, and keeps nothing half-made", async () => {
    const o = await owner();
    setStripeFetch(offlineStripeFetch);
    const res = await connect(o.cookie);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "not_ready", message: "Stripe isn't answering right now. Try again in a minute." });
    expect(await row(o.page.id)).toBeNull();
    expect(await status(o.cookie)).toEqual(NOT_CONNECTED);
  });

  it("is hidden while the store is off", async () => {
    const o = await owner();
    setStoreEnabledForTests(false);
    expect((await connect(o.cookie)).status).toBe(404);
    expect((await disconnect(o.cookie)).status).toBe(404);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("the status of a page's Stripe account", () => {
  it("comes from Stripe: can sell once card payments are active, checked at most once a minute", async () => {
    const o = await owner();
    await connect(o.cookie);
    const accountId = (await row(o.page.id))!.account_id;
    fake.finishOnboarding(accountId);

    // The seller comes back from Stripe: the first look asks Stripe, whenever onboarding started.
    expect(await status(o.cookie)).toEqual({ ready: true, connected: true, canSell: true, detailsSubmitted: true, dashboardUrl: "https://dashboard.stripe.com" });
    expect(accountReads()).toHaveLength(1);
    const read = accountReads()[0]!;
    expect(read.account).toBeNull();
    expect(read.path).toBe(`/v1/accounts/${accountId}`);
    expect(await row(o.page.id)).toMatchObject({ can_sell: 1, details_submitted: 1 });

    // Stripe restricts card payments: the editor sees it on the next look after a minute, not before.
    fake.accounts.get(accountId)!.capabilities.card_payments = "inactive";
    expect(await status(o.cookie)).toMatchObject({ canSell: true });
    expect(accountReads()).toHaveLength(1);
    await aMinuteLater(o.page.id);
    expect(await status(o.cookie)).toEqual({ ready: true, connected: true, canSell: false, detailsSubmitted: true, dashboardUrl: "https://dashboard.stripe.com" });
    expect(accountReads()).toHaveLength(2);
    expect(await row(o.page.id)).toMatchObject({ can_sell: 0 });
  });

  it("can't sell while details are still due, or once Stripe disables the account", async () => {
    const o = await owner();
    await connect(o.cookie);
    const accountId = (await row(o.page.id))!.account_id;
    expect(await status(o.cookie)).toEqual({ ready: true, connected: true, canSell: false, detailsSubmitted: false });

    fake.finishOnboarding(accountId);
    fake.accounts.get(accountId)!.requirements.disabled_reason = "rejected.other";
    await aMinuteLater(o.page.id);
    expect(await status(o.cookie)).toMatchObject({ connected: true, canSell: false });
  });

  it("shows what was last known when Stripe isn't answering", async () => {
    const o = await owner();
    await connect(o.cookie);
    fake.finishOnboarding((await row(o.page.id))!.account_id);
    expect(await status(o.cookie)).toMatchObject({ canSell: true });

    await aMinuteLater(o.page.id);
    setStripeFetch(offlineStripeFetch);
    expect(await status(o.cookie)).toEqual({ ready: true, connected: true, canSell: true, detailsSubmitted: true, dashboardUrl: "https://dashboard.stripe.com" });
    expect(await row(o.page.id)).toMatchObject({ can_sell: 1 });
  });
});

describe("who can do what", () => {
  it("admins see the status, but only the owner connects or disconnects; editors can't see it", async () => {
    const o = await owner();
    const admin = await helper(o.cookie, "admin");
    const editor = await helper(o.cookie, "editor");

    expect((await connect(admin)).status).toBe(401);
    expect(accountCreates()).toHaveLength(0);
    expect(await status(admin)).toEqual(NOT_CONNECTED);

    await connect(o.cookie);
    expect(await status(admin)).toMatchObject({ connected: true });
    const refused = await connect(admin);
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { message: string }).message).toBe("Only the page's owner can connect or disconnect Stripe.");
    expect((await disconnect(admin)).status).toBe(401);
    expect(await row(o.page.id)).not.toBeNull();

    for (const res of [await call("/api/page/store", { cookie: editor }), await connect(editor), await disconnect(editor)]) expect(res.status).toBe(401);
    expect(accountCreates()).toHaveLength(1);
    expect(fake.accountLinks).toHaveLength(1);
  });
});

describe("disconnecting Stripe", () => {
  it("unlinks the account from the page but leaves it at Stripe; connecting again makes a new one", async () => {
    const o = await owner();
    await connect(o.cookie);
    const first = (await row(o.page.id))!.account_id;
    const before = fake.requests.length;

    const res = await disconnect(o.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(NOT_CONNECTED);
    expect(fake.requests.length).toBe(before);
    expect(fake.accounts.has(first)).toBe(true);
    expect(await row(o.page.id)).toBeNull();
    expect(await status(o.cookie)).toEqual(NOT_CONNECTED);

    await connect(o.cookie);
    const second = (await row(o.page.id))!.account_id;
    expect(second).not.toBe(first);
    expect(accountCreates()).toHaveLength(2);
    expect(fake.accountLinks.at(-1)!.account).toBe(second);
  });
});

describe("reading a v1 account", () => {
  const account = (over: Record<string, unknown>) =>
    ({
      charges_enabled: true,
      details_submitted: true,
      capabilities: { card_payments: "active", transfers: "active" },
      requirements: { currently_due: [], past_due: [], disabled_reason: null },
      ...over,
    }) as unknown as Stripe.Account;

  it("can sell when charges are on, card payments are active and Stripe hasn't disabled it", () => {
    expect(statusOf(account({}))).toEqual({ canSell: true, detailsSubmitted: true });
  });

  it("can't sell until charges are enabled and card payments are active", () => {
    expect(statusOf(account({ charges_enabled: false })).canSell).toBe(false);
    expect(statusOf(account({ capabilities: { card_payments: "inactive" } })).canSell).toBe(false);
    expect(statusOf(account({ capabilities: {} })).canSell).toBe(false);
  });

  it("hasn't had its details submitted while anything is currently due or past due, or Stripe hasn't got them", () => {
    expect(statusOf(account({ requirements: { currently_due: ["external_account"], past_due: [], disabled_reason: null } })).detailsSubmitted).toBe(false);
    expect(statusOf(account({ requirements: { currently_due: [], past_due: ["business_type"], disabled_reason: null } })).detailsSubmitted).toBe(false);
    expect(statusOf(account({ details_submitted: false })).detailsSubmitted).toBe(false);
    expect(statusOf(account({ requirements: null })).detailsSubmitted).toBe(true);
  });

  it("can't sell once Stripe gives a reason it's disabled", () => {
    expect(statusOf(account({ requirements: { currently_due: [], past_due: [], disabled_reason: "rejected.fraud" } }))).toEqual({ canSell: false, detailsSubmitted: true });
  });
});

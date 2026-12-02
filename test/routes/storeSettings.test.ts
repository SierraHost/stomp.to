import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageView } from "../../src/worker/services/pages";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { call, signIn, uniqueHandle } from "../helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
  setStoreEnabledForTests(true);
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(false);
  vi.restoreAllMocks();
});

async function owner() {
  const cookie = await signIn(`${uniqueHandle("own")}@example.com`);
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("pol") } })).json()) as PageView;
  return { cookie, pageId: page.id };
}

/** Gives the page a connected Stripe account (that can sell), and returns its id. */
async function connected(pageId: string) {
  const account = `acct_${pageId}`;
  await env.DB.prepare("INSERT INTO stripe_accounts (page_id, account_id, can_sell, details_submitted, updated_at) VALUES (?, ?, 1, 1, ?)").bind(pageId, account, Date.now()).run();
  return account;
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

const settings = async (cookie: string) => ((await (await call("/api/page/store", { cookie })).json()) as { settings: unknown }).settings;
const patch = (cookie: string, json: unknown) => call("/api/page/store/settings", { method: "PATCH", cookie, json });
const message = async (res: Response) => ((await res.json()) as { message: string }).message;

describe("the store's refund policy and sales tax", () => {
  it("starts as 'All sales final.' with no sales tax; owners and admins change it, editors can't", async () => {
    const o = await owner();
    expect(await settings(o.cookie)).toEqual({ refundPolicy: "final", refundText: "", chargeTax: false, policyText: "All sales final." });
    const two = await patch(o.cookie, { refundPolicy: "14days" });
    expect(two.status).toBe(200);
    expect(((await two.json()) as { settings: unknown }).settings).toEqual({ refundPolicy: "14days", refundText: "", chargeTax: false, policyText: "Refunds within 14 days of purchase. Contact the seller." });
    const admin = await helper(o.cookie, "admin");
    fake.setTaxStatus(await connected(o.pageId), "active");
    expect((await patch(admin, { refundPolicy: "custom", refundText: "  Swaps within 30 days.  ", chargeTax: true })).status).toBe(200);
    expect(await settings(o.cookie)).toEqual({ refundPolicy: "custom", refundText: "Swaps within 30 days.", chargeTax: true, policyText: "Swaps within 30 days." });
    const editor = await helper(o.cookie, "editor");
    expect((await call("/api/page/store", { cookie: editor })).status).toBe(401);
    expect((await patch(editor, { refundPolicy: "final" })).status).toBe(401);
    expect(await settings(o.cookie)).toMatchObject({ refundPolicy: "custom" });
  });

  it("needs words for a policy of the seller's own, up to 500 characters, through the content check", async () => {
    const o = await owner();
    const empty = await patch(o.cookie, { refundPolicy: "custom" });
    expect(empty.status).toBe(400);
    expect(await message(empty)).toBe("Write your refund policy, or pick one of the others.");
    expect((await patch(o.cookie, { refundPolicy: "custom", refundText: "x".repeat(501) })).status).toBe(400);
    const unsafe = await patch(o.cookie, { refundPolicy: "custom", refundText: "unsafe-test refunds" });
    expect(unsafe.status).toBe(422);
    expect(await settings(o.cookie)).toMatchObject({ refundPolicy: "final" });
    // Text kept for later doesn't change the policy until it's picked.
    expect((await patch(o.cookie, { refundText: "Swaps only." })).status).toBe(200);
    expect(await settings(o.cookie)).toMatchObject({ refundPolicy: "final", refundText: "Swaps only.", policyText: "All sales final." });
  });

  it("turns on sales tax only once Stripe Tax is set up on the seller's account, and warns when it no longer is", async () => {
    const o = await owner();
    const taxSettings = () => fake.requests.filter((r) => r.method === "GET" && r.path === "/v1/tax/settings");
    // No Stripe account yet.
    const none = await patch(o.cookie, { chargeTax: true });
    expect(none.status).toBe(400);
    expect(await message(none)).toBe("Connect Stripe first, then turn on sales tax.");
    const account = await connected(o.pageId);
    // Stripe Tax still needs its settings (a new account has no head office address).
    const pending = await patch(o.cookie, { chargeTax: true, refundPolicy: "14days" });
    expect(pending.status).toBe(400);
    expect(await message(pending)).toBe("Stripe Tax isn't set up on your Stripe account yet. Finish its settings in Stripe, then turn this on.");
    expect(taxSettings().at(-1)).toMatchObject({ account });
    // Nothing of a refused change is kept.
    expect(await settings(o.cookie)).toMatchObject({ chargeTax: false, refundPolicy: "final" });
    const store = async () => (await (await call("/api/page/store", { cookie: o.cookie })).json()) as { settings: { chargeTax: boolean }; taxProblem: string | null };
    // Sales tax off: Stripe Tax isn't asked about.
    const asked = taxSettings().length;
    expect((await store()).taxProblem).toBeNull();
    expect(taxSettings()).toHaveLength(asked);

    fake.setTaxStatus(account, "active");
    expect((await patch(o.cookie, { chargeTax: true })).status).toBe(200);
    expect(await store()).toMatchObject({ settings: { chargeTax: true }, taxProblem: null });

    // The seller's Stripe Tax settings stop being complete: Selling says so; the setting stays as the seller left it.
    fake.setTaxStatus(account, "pending");
    expect(await store()).toMatchObject({
      settings: { chargeTax: true },
      taxProblem: "Stripe Tax isn't set up on your Stripe account any more, so sales tax can't be worked out at checkout. Finish its settings in Stripe, or turn sales tax off.",
    });
    // Turning it off needs nothing from Stripe.
    expect((await patch(o.cookie, { chargeTax: false })).status).toBe(200);
    expect(await store()).toMatchObject({ settings: { chargeTax: false }, taxProblem: null });
  });

  it("doesn't turn on sales tax when Stripe doesn't answer", async () => {
    const o = await owner();
    await connected(o.pageId);
    vi.spyOn(console, "error").mockImplementation(() => {});
    setStripeFetch(async () => Response.json({ error: { type: "api_error", message: "down" } }, { status: 500, headers: { "stripe-should-retry": "false" } }));
    const res = await patch(o.cookie, { chargeTax: true });
    expect(res.status).toBe(503);
    expect(await message(res)).toBe("Stripe isn't answering right now. Try again in a minute.");
    expect(await settings(o.cookie)).toMatchObject({ chargeTax: false });
  });

  it("isn't there while the store is off", async () => {
    const o = await owner();
    setStoreEnabledForTests(false);
    expect((await patch(o.cookie, { refundPolicy: "14days" })).status).toBe(404);
    expect((await call("/api/page/store/discounts", { cookie: o.cookie })).status).toBe(404);
  });
});

describe("discount codes", () => {
  const list = async (cookie: string) => ((await (await call("/api/page/store/discounts", { cookie })).json()) as { discounts: unknown[] }).discounts;
  const add = (cookie: string, json: unknown) => call("/api/page/store/discounts", { method: "POST", cookie, json });

  it("owners and admins add, list and remove codes; editors can't", async () => {
    const o = await owner();
    expect(await list(o.cookie)).toEqual([]);
    const endsAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const res = await add(o.cookie, { code: "bread25", percent: 25, endsAt, maxUses: 10 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { discounts: unknown[] }).discounts).toEqual([{ code: "BREAD25", percent: 25, cents: null, endsAt, maxUses: 10, uses: 0 }]);
    const admin = await helper(o.cookie, "admin");
    expect((await add(admin, { code: "FIVEOFF", cents: 500 })).status).toBe(200);
    expect(await list(o.cookie)).toEqual([
      { code: "BREAD25", percent: 25, cents: null, endsAt, maxUses: 10, uses: 0 },
      { code: "FIVEOFF", percent: null, cents: 500, endsAt: null, maxUses: null, uses: 0 },
    ]);
    const editor = await helper(o.cookie, "editor");
    expect((await call("/api/page/store/discounts", { cookie: editor })).status).toBe(401);
    expect((await add(editor, { code: "MINE", percent: 50 })).status).toBe(401);
    expect((await call("/api/page/store/discounts/FIVEOFF", { method: "DELETE", cookie: editor })).status).toBe(401);
    const gone = await call("/api/page/store/discounts/fiveoff", { method: "DELETE", cookie: o.cookie });
    expect(gone.status).toBe(200);
    expect(((await gone.json()) as { discounts: { code: string }[] }).discounts.map((d) => d.code)).toEqual(["BREAD25"]);
    expect((await call("/api/page/store/discounts/NOPE", { method: "DELETE", cookie: o.cookie })).status).toBe(404);
  });

  it("takes codes of 3–20 letters and numbers, and exactly one of a percent or an amount off", async () => {
    const o = await owner();
    for (const code of ["AB", "A".repeat(21), "TEN-OFF", "half off", "ÉTÉ"]) {
      const res = await add(o.cookie, { code, percent: 10 });
      expect(res.status).toBe(400);
      expect(await message(res)).toBe("Use 3 to 20 letters and numbers for the code.");
    }
    const both = await add(o.cookie, { code: "BOTH", percent: 10, cents: 100 });
    expect(both.status).toBe(400);
    expect(await message(both)).toBe("Pick a percent off or an amount off, not both.");
    expect(await message(await add(o.cookie, { code: "NONE" }))).toBe("Pick a percent off or an amount off, not both.");
    expect((await add(o.cookie, { code: "TOOMUCH", percent: 101 })).status).toBe(400);
    expect((await add(o.cookie, { code: "ZERO", cents: 0 })).status).toBe(400);
    const past = await add(o.cookie, { code: "PAST", percent: 10, endsAt: new Date(Date.now() - 1000).toISOString() });
    expect(past.status).toBe(400);
    expect(await message(past)).toBe("Pick an end date in the future.");
    expect((await add(o.cookie, { code: "TWICE", percent: 10 })).status).toBe(200);
    const twice = await add(o.cookie, { code: "twice", cents: 100 });
    expect(twice.status).toBe(409);
    expect(await message(twice)).toBe("You already have that code.");
    // Codes are words buyers type and sellers share: they go through the same content check as page text.
    expect((await add(o.cookie, { code: "badslogan", percent: 10 })).status).toBe(422);
    expect(await env.DB.prepare("SELECT code FROM discount_codes WHERE page_id = ? ORDER BY code").bind(o.pageId).all()).toMatchObject({ results: [{ code: "TWICE" }] });
  });
});

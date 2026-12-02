import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { postWebhook, stripeEvent, webhookSecret } from "../fixtures/stripe";
import { call } from "../helpers";

afterEach(() => setStoreEnabledForTests(null));

const completed = () => stripeEvent("checkout.session.completed", { id: "cs_test_1", object: "checkout.session" }, { account: "acct_seller_1" });

describe("Stripe webhooks while the store is off", () => {
  // Off whatever STORE_ENABLED says in wrangler.jsonc: these test the switch, not production's value.
  beforeEach(() => setStoreEnabledForTests(false));

  it.each(["connect", "platform"] as const)("/stripe/%s answers 404, even to a correctly signed event", async (kind) => {
    const res = await postWebhook(kind, completed());
    expect(res.status).toBe(404);
  });

  it("GET /api/config says the store is off", async () => {
    const res = await call("/api/config");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ storeEnabled: false });
  });
});

describe("Stripe webhooks while the store is on", () => {
  it.each(["connect", "platform"] as const)("/stripe/%s acknowledges a signed event", async (kind) => {
    setStoreEnabledForTests(true);
    const res = await postWebhook(kind, completed());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
  });

  it.each(["connect", "platform"] as const)("/stripe/%s refuses a forged or missing signature", async (kind) => {
    setStoreEnabledForTests(true);
    expect((await postWebhook(kind, completed(), { secret: "whsec_forged" })).status).toBe(400);
    expect((await postWebhook(kind, completed(), { signature: null })).status).toBe(400);
  });

  it("keeps the two endpoints' secrets apart", async () => {
    setStoreEnabledForTests(true);
    expect((await postWebhook("platform", completed(), { secret: webhookSecret("connect") })).status).toBe(400);
    expect((await postWebhook("connect", completed(), { secret: webhookSecret("platform") })).status).toBe(400);
  });

  it("GET /api/config says the store is on", async () => {
    setStoreEnabledForTests(true);
    expect(await (await call("/api/config")).json()).toMatchObject({ storeEnabled: true });
  });
});

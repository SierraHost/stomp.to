import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dollars } from "../../src/shared/prices";
import { type AgencyOffer, agencyMonthlyUsd, NO_AGENCY, platformBilling, PRO_GRACE_MS } from "../../src/worker/billing";
import { newId } from "../../src/worker/db/client";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { createPage } from "../../src/worker/services/pages";
import { giveAgency, givePro } from "../fixtures/plans";
import { AGENCY_PRICE, fakeStripe, type FakeStripe, offlineStripeFetch } from "../fixtures/stripe";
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

const DAY = 86_400_000;
const billing = (extra: Partial<typeof env> = {}) => platformBilling({ ...env, ...extra });
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
const sessions = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/checkout/sessions");

describe("Agency's offer", () => {
  it("is the deployment's numbers, with every setting in place", () => {
    expect(billing().agencyOffer()).toEqual({ monthlyUsd: 20, includedClients: 10, extraClientUsd: 2, maxClients: 100 });
  });

  it("is none without a price id, quietly", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(billing({ STRIPE_AGENCY_PRICE_ID: "" }).agencyOffer()).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it("is none, said once in the log, when a number is wrong", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ten = billing({ AGENCY_INCLUDED_CLIENTS: "ten" });
    expect(ten.agencyOffer()).toBeNull();
    expect(ten.agencyOffer()).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0])).toContain("AGENCY_INCLUDED_CLIENTS");
    expect(billing({ AGENCY_MAX_CLIENTS: "5" }).agencyOffer()).toBeNull();
    expect(billing({ AGENCY_MONTHLY_USD: "0" }).agencyOffer()).toBeNull();
    expect(billing({ AGENCY_EXTRA_CLIENT_USD: "-1" }).agencyOffer()).toBeNull();
    expect(billing({ AGENCY_MONTHLY_USD: "" }).agencyOffer()).toBeNull();
  });

  it("takes prices with cents, and adds them up exactly", () => {
    const offer = billing({ AGENCY_MONTHLY_USD: "10", AGENCY_EXTRA_CLIENT_USD: "0.75" }).agencyOffer()!;
    expect(offer).toEqual({ monthlyUsd: 10, includedClients: 10, extraClientUsd: 0.75, maxClients: 100 });
    expect(agencyMonthlyUsd(offer, 13)).toBe(12.25);
    expect(agencyMonthlyUsd({ ...offer, extraClientUsd: 0.7 }, 13)).toBe(12.1);
    expect([dollars(offer.monthlyUsd), dollars(offer.extraClientUsd), dollars(12.25), dollars(2.5), dollars(1200)]).toEqual(["$10", "$0.75", "$12.25", "$2.50", "$1,200"]);
  });

  it("costs the monthly price up to the included pages, then each one after", () => {
    const offer: AgencyOffer = { monthlyUsd: 20, includedClients: 10, extraClientUsd: 2, maxClients: 100 };
    expect([0, 1, 10, 11, 30, 100].map((n) => agencyMonthlyUsd(offer, n))).toEqual([20, 20, 20, 22, 60, 200]);
  });
});

describe("who has Agency on", () => {
  it("goes by Pro's rule: a paid period, with three days' grace", async () => {
    const [active, grace, ended, canceled, none] = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser(), makeUser()]);
    await giveAgency(active, { billedClients: 12, maxClients: 150 });
    await giveAgency(grace, { periodEnd: Date.now() - 2 * DAY });
    await giveAgency(ended, { periodEnd: Date.now() - PRO_GRACE_MS - DAY });
    await giveAgency(canceled, { status: "canceled" });
    const b = billing();
    expect(await Promise.all([active, grace, ended, canceled, none].map((u) => b.isAgency(u)))).toEqual([true, true, false, false, false]);
    expect(await b.agencyStatus(active)).toMatchObject({ active: true, status: "active", billedClients: 12, maxClients: 150, cancelAtPeriodEnd: false });
    expect(await b.agencyStatus(ended)).toMatchObject({ active: false, billedClients: 1, maxClients: null });
    expect(await b.agencyStatus(none)).toEqual(NO_AGENCY);
  });

  it("reads any number of accounts and pages at once", async () => {
    const owners = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser()]);
    for (const u of owners.slice(0, 3)) await giveAgency(u);
    await giveAgency(owners[3]!, { status: "canceled" });
    const userIds = [...Array.from({ length: 146 }, () => newId()), ...owners];
    expect(await billing().agenciesAmong(userIds)).toEqual(new Set(owners.slice(0, 3)));

    const owner = await makeUser();
    const pro = [(await createPage(db(), owner, uniqueHandle("agp"))).id, (await createPage(db(), owner, uniqueHandle("agp"))).id];
    for (const p of pro) await givePro(p);
    const pageIds = [...Array.from({ length: 148 }, () => newId()), ...pro];
    expect(await billing().proPagesAmong(pageIds)).toEqual(new Set(pro));
    expect(await billing().agenciesAmong([])).toEqual(new Set());
  });
});

describe("buying Agency", () => {
  it("is Stripe's checkout for the account's client pages, on the site's own account; a double tap gets the same one", async () => {
    const email = `${uniqueHandle("ag")}@example.com`;
    const userId = await makeUser(email);
    const { url } = await billing().startAgencyCheckout({ userId, origin: ORIGIN, clients: 12 });
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const [sent] = sessions();
    expect(sent).toMatchObject({ account: null, key: "rk_test_stomp" });
    expect(sent!.body).toMatchObject({
      mode: "subscription",
      line_items: [{ price: AGENCY_PRICE.id, quantity: "12" }],
      client_reference_id: userId,
      metadata: { account_id: userId },
      subscription_data: { metadata: { account_id: userId } },
      customer_email: email,
      success_url: `${ORIGIN}/edit/settings/plan?agency=done`,
      cancel_url: `${ORIGIN}/edit/settings/plan?agency=cancel`,
    });
    expect(sent!.body.excluded_payment_method_types).toMatchObject({ 0: "klarna" });
    expect(sent!.idempotencyKey).toMatch(new RegExp(`^stomp-agency-${userId}-\\d+$`));
    expect((await billing().startAgencyCheckout({ userId, origin: ORIGIN, clients: 12 })).url).toBe(url);
    expect(fake.checkoutSessions.size).toBe(1);
  });

  it("bills at least one client page", async () => {
    await billing().startAgencyCheckout({ userId: await makeUser(), origin: ORIGIN, clients: 0 });
    expect(sessions()[0]!.body.line_items).toEqual([{ price: AGENCY_PRICE.id, quantity: "1" }]);
  });

  it("is refused while Agency is on, and where it isn't sold", async () => {
    const on = await makeUser();
    await giveAgency(on);
    expect(await refusal(billing().startAgencyCheckout({ userId: on, origin: ORIGIN, clients: 3 }))).toEqual({ code: "invalid_input", message: "Agency is already on for this account." });
    expect(await refusal(billing({ STRIPE_AGENCY_PRICE_ID: "" }).startAgencyCheckout({ userId: await makeUser(), origin: ORIGIN, clients: 3 }))).toEqual({
      code: "not_ready",
      message: "Agency isn't available yet.",
    });
    expect(sessions()).toHaveLength(0);
  });

  it("reuses the account's Stripe customer when it had Agency before", async () => {
    const userId = await makeUser();
    await giveAgency(userId, { status: "canceled", customerId: "cus_before" });
    await billing().startAgencyCheckout({ userId, origin: ORIGIN, clients: 2 });
    expect(sessions()[0]!.body).toMatchObject({ customer: "cus_before" });
    expect(sessions()[0]!.body.customer_email).toBeUndefined();
  });
});

describe("Agency's billing portal", () => {
  it("is for accounts that have had Agency, on Pro's portal configuration, back to Settings → Plan", async () => {
    expect(await refusal(billing().openAgencyPortal({ userId: await makeUser(), origin: ORIGIN }))).toEqual({ code: "invalid_input", message: "This account doesn't have Agency yet." });
    const userId = await makeUser();
    const customer = `cus_portal_${userId}`;
    fake.customers.set(customer, { id: customer, object: "customer" });
    fake.owners.set(customer, null);
    await giveAgency(userId, { customerId: customer });
    const { url } = await billing().openAgencyPortal({ userId, origin: ORIGIN });
    expect(url).toMatch(/^https:\/\/billing\.stripe\.test\//);
    const sent = fake.requests.find((r) => r.path === "/v1/billing_portal/sessions")!;
    expect(sent.body).toEqual({ customer, configuration: "bpc_test_pro", return_url: `${ORIGIN}/edit/settings/plan` });
  });
});

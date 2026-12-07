import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainState } from "../../src/shared/domains";
import { NO_PRO, platformBilling, PRO_GRACE_MS } from "../../src/worker/billing";
import { newId } from "../../src/worker/db/client";
import { setStripeFetch, stripeFor } from "../../src/worker/payments/stripe/client";
import { HANDOVER_DOMAIN_PLAN, handoverBlock } from "../../src/worker/services/members";
import { createPage } from "../../src/worker/services/pages";
import { owner } from "../api";
import { domainCall } from "../fixtures/domains";
import { giveAgency, giveDomainPlan, givePro } from "../fixtures/plans";
import { DOMAIN_PRICE, fakeStripe, type FakeStripe, offlineStripeFetch, postWebhook, stripeEvent } from "../fixtures/stripe";
import { call, db, makeUser, ORIGIN, signIn, uniqueHandle } from "../helpers";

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
const sessionAt = (url: string) => new URL(url).pathname.split("/").pop()!;
const platformEvent = (type: string, object: Record<string, unknown>) => postWebhook("platform", stripeEvent(type, object));
const row = (table: "domain_plans" | "pro_plans", pageId: string) => env.DB.prepare(`SELECT * FROM ${table} WHERE page_id = ?`).bind(pageId).first<{ status: string; subscription_id: string; current_period_end: number }>();
const newPageId = async () => (await createPage(db(), await makeUser(), uniqueHandle("dp"))).id;

describe("the domain plan's offer", () => {
  it("is the deployment's yearly price, with cents allowed", () => {
    expect(billing().domainOffer()).toEqual({ yearlyUsd: 15 });
    expect(billing({ DOMAIN_YEARLY_USD: "12.50" }).domainOffer()).toEqual({ yearlyUsd: 12.5 });
  });

  it("is none without a price id, quietly", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(billing({ STRIPE_DOMAIN_PRICE_ID: "" }).domainOffer()).toBeNull();
    expect(billing({ STRIPE_DOMAIN_PRICE_ID: "", DOMAIN_YEARLY_USD: "" }).domainOffer()).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it("is none, said once in the log, when the price is wrong or the portal isn't set", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const wrong = billing({ DOMAIN_YEARLY_USD: "fifteen" });
    expect(wrong.domainOffer()).toBeNull();
    expect(wrong.domainOffer()).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0])).toContain("DOMAIN_YEARLY_USD");
    expect(billing({ DOMAIN_YEARLY_USD: "0" }).domainOffer()).toBeNull();
    expect(billing({ DOMAIN_YEARLY_USD: "" }).domainOffer()).toBeNull();
    expect(billing({ STRIPE_PORTAL_CONFIGURATION_ID: "" }).domainOffer()).toBeNull();
  });
});

describe("who has a domain plan on", () => {
  it("goes by Pro's rule: a paid period, with three days' grace", async () => {
    const [active, grace, ended, canceled, none] = await Promise.all([newPageId(), newPageId(), newPageId(), newPageId(), newPageId()]);
    await giveDomainPlan(active);
    await giveDomainPlan(grace, { periodEnd: Date.now() - 2 * DAY });
    await giveDomainPlan(ended, { periodEnd: Date.now() - PRO_GRACE_MS - DAY });
    await giveDomainPlan(canceled, { status: "canceled" });
    const b = billing();
    expect(await Promise.all([active, grace, ended, canceled, none].map((p) => b.hasDomainPlan(p)))).toEqual([true, true, false, false, false]);
    expect(await b.domainStatus(active)).toMatchObject({ active: true, status: "active", cancelAtPeriodEnd: false });
    expect(await b.domainStatus(none)).toEqual(NO_PRO);
    const many = [...Array.from({ length: 140 }, () => newId()), active, grace, ended];
    expect(await b.domainPlansAmong(many)).toEqual(new Set([active, grace]));
  });

  it("is a different plan from Pro: one never turns the other on", async () => {
    const pageId = await newPageId();
    await giveDomainPlan(pageId);
    expect(await billing().isPro(pageId)).toBe(false);
  });
});

describe("buying a domain plan", () => {
  it("is Stripe's checkout for a yearly price, marked as a domain plan, back to Settings → Custom domain", async () => {
    const email = `${uniqueHandle("dp")}@example.com`;
    const userId = await makeUser(email);
    const pageId = (await createPage(db(), userId, uniqueHandle("dp"))).id;
    const { url } = await billing().startDomainCheckout({ pageId, userId, origin: ORIGIN });
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const [sent] = sessions();
    expect(sent).toMatchObject({ account: null, key: "rk_test_stomp" });
    expect(sent!.body).toMatchObject({
      mode: "subscription",
      line_items: [{ price: DOMAIN_PRICE.id, quantity: "1" }],
      client_reference_id: pageId,
      metadata: { page_id: pageId, kind: "domain" },
      subscription_data: { metadata: { page_id: pageId, kind: "domain" } },
      customer_email: email,
      success_url: `${ORIGIN}/edit/settings/domain?plan=done`,
      cancel_url: `${ORIGIN}/edit/settings/domain?plan=cancel`,
    });
    expect(sent!.idempotencyKey).toMatch(new RegExp(`^stomp-domain-${pageId}-\\d+$`));
    expect((await billing().startDomainCheckout({ pageId, userId, origin: ORIGIN })).url).toBe(url);
    expect(fake.checkoutSessions.size).toBe(1);
  });

  it("is refused while the page has one, and where it isn't sold", async () => {
    const pageId = await newPageId();
    await giveDomainPlan(pageId);
    expect(await refusal(billing().startDomainCheckout({ pageId, userId: await makeUser(), origin: ORIGIN }))).toEqual({ code: "invalid_input", message: "This page already has a domain plan." });
    expect(await refusal(billing({ STRIPE_DOMAIN_PRICE_ID: "" }).startDomainCheckout({ pageId: await newPageId(), userId: await makeUser(), origin: ORIGIN }))).toEqual({
      code: "not_ready",
      message: "Domain plans aren't available yet.",
    });
    expect(sessions()).toHaveLength(0);
  });
});

describe("Stripe's events for a domain plan", () => {
  it("write domain_plans, never pro_plans, and keep it in step", async () => {
    const pageId = await newPageId();
    const userId = await makeUser();
    const { url } = await billing().startDomainCheckout({ pageId, userId, origin: ORIGIN });
    const done = fake.completeSubscription(sessionAt(url));
    expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    const plan = await row("domain_plans", pageId);
    expect(plan).toMatchObject({ status: "active", subscription_id: done.subscription.id });
    // A year's period, from the yearly price.
    expect(plan!.current_period_end - Date.now()).toBeGreaterThan(360 * DAY);
    expect(await row("pro_plans", pageId)).toBeNull();
    expect(await billing().hasDomainPlan(pageId)).toBe(true);

    // Cancelled in the portal: Stripe updates the subscription, then ends it.
    Object.assign(fake.subscriptions.get(done.subscription.id)!, { cancel_at_period_end: true });
    expect((await platformEvent("customer.subscription.updated", structuredClone(fake.subscriptions.get(done.subscription.id)!))).status).toBe(200);
    expect(await billing().domainStatus(pageId)).toMatchObject({ active: true, cancelAtPeriodEnd: true });
    fake.endSubscription(done.subscription.id);
    expect((await platformEvent("customer.subscription.deleted", structuredClone(fake.subscriptions.get(done.subscription.id)!))).status).toBe(200);
    expect(await row("domain_plans", pageId)).toMatchObject({ status: "canceled" });
    expect(await billing().hasDomainPlan(pageId)).toBe(false);
    expect(await row("pro_plans", pageId)).toBeNull();
  });

  it("find the plan by its subscription when an event doesn't say whose it is", async () => {
    const pageId = await newPageId();
    const { url } = await billing().startDomainCheckout({ pageId, userId: await makeUser(), origin: ORIGIN });
    const done = fake.completeSubscription(sessionAt(url));
    expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    // The subscription's metadata gone (edited in Stripe's Dashboard): the plan holding it still claims it.
    const sub = fake.subscriptions.get(done.subscription.id)!;
    sub.metadata = {};
    fake.renewSubscription(sub.id, "failed");
    expect((await platformEvent("customer.subscription.updated", structuredClone(sub))).status).toBe(200);
    expect(await row("domain_plans", pageId)).toMatchObject({ status: "past_due" });
    expect(await row("pro_plans", pageId)).toBeNull();
  });

  it("a Pro subscription with page_id alone still goes to pro_plans", async () => {
    const pageId = await newPageId();
    const session = await stripeFor(env).checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: "price_test_pro", quantity: 1 }],
      metadata: { page_id: pageId },
      subscription_data: { metadata: { page_id: pageId } },
      success_url: `${ORIGIN}/`,
    });
    const done = fake.completeSubscription(session.id);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(await row("pro_plans", pageId)).toMatchObject({ status: "active" });
    expect(await row("domain_plans", pageId)).toBeNull();
  });
});

describe("a domain plan and a page's handover", () => {
  it("blocks the handover while it bills, and is dropped with the takeover once it has ended", async () => {
    const pageId = await newPageId();
    await giveDomainPlan(pageId);
    expect(await handoverBlock(db(), pageId)).toBe(HANDOVER_DOMAIN_PLAN);
    await env.DB.prepare("UPDATE domain_plans SET cancel_at_period_end = 1, current_period_end = ? WHERE page_id = ?").bind(Date.UTC(2027, 0, 15), pageId).run();
    expect(await handoverBlock(db(), pageId)).toBe("The domain plan is canceled and ends on January 15, 2027. You can hand this page over after that.");
    await giveDomainPlan(pageId, { status: "canceled" });
    expect(await handoverBlock(db(), pageId)).toBeNull();
  });

  it("an ended domain plan goes with the old owner when the page changes hands", async () => {
    const a = await owner("dph");
    await giveDomainPlan(a.page.id, { status: "canceled" });
    const email = `${uniqueHandle("new")}@example.com`;
    const offer = await call("/api/page/handover", { method: "POST", cookie: a.cookie, json: { email } });
    expect(offer.status).toBe(200);
    const token = new URL(((await offer.json()) as { devLink: string }).devLink).searchParams.get("t")!;
    const b = await signIn(email);
    const accepted = await call("/invite", { method: "POST", cookie: b, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
    expect(accepted.status).toBe(302);
    expect(await row("domain_plans", a.page.id)).toBeNull();
  });
});

describe("the domain plan in the editor", () => {
  it("owners and admins buy it while custom domains are on; editors, staff and covered pages can't", async () => {
    const a = await owner("dpe");
    // Custom domains off: nothing to buy.
    expect((await call("/api/page/domain/plan/checkout", { method: "POST", cookie: a.cookie })).status).toBe(404);
    const res = await domainCall("/api/page/domain/plan/checkout", { method: "POST", cookie: a.cookie });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const people = (await (await call("/api/page/people", { cookie: a.cookie })).json()) as { activity: { action: string }[] };
    expect(people.activity.map((x) => x.action)).toContain("started buying a domain plan");

    // An Agency client page: the agency covers its domain.
    await giveAgency(a.userId);
    const covered = await domainCall("/api/page/domain/plan/checkout", { method: "POST", cookie: a.cookie });
    expect(covered.status).toBe(400);
    expect(((await covered.json()) as { message: string }).message).toBe("An Agency account already covers this page's domain.");

    // An editor of another page.
    const b = await owner("dpe");
    const email = `${uniqueHandle("ed")}@example.com`;
    const invite = await call("/api/page/people", { method: "POST", cookie: b.cookie, json: { email, role: "editor" } });
    const t = new URL(((await invite.json()) as { devLink: string }).devLink).searchParams.get("t")!;
    const editor = await signIn(email);
    const joined = await call("/invite", { method: "POST", cookie: editor, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t }).toString() });
    const cookie = `${editor}; ${(joined.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0]}`;
    expect((await domainCall("/api/page/domain/plan/checkout", { method: "POST", cookie })).status).toBe(401);
    expect((await domainCall("/api/page/domain/plan/portal", { method: "POST", cookie })).status).toBe(401);
  });

  it("isn't sold to a page with Pro, whose Pro covers its domain", async () => {
    const a = await owner("dpe");
    await givePro(a.page.id);
    const covered = await domainCall("/api/page/domain/plan/checkout", { method: "POST", cookie: a.cookie });
    expect(covered.status).toBe(400);
    expect(((await covered.json()) as { message: string }).message).toBe("Pro already covers this page's domain.");
    expect(sessions()).toHaveLength(0);
  });

  it("stays on a page that gets Pro or becomes a client page until its owner cancels it, and its billing still opens", async () => {
    for (const cover of ["pro", "agency"] as const) {
      const a = await owner("dpe");
      await giveDomainPlan(a.page.id);
      // The plan's customer, as Stripe has it (giveDomainPlan names it).
      const customer = `cus_domain_${a.page.id}`;
      fake.customers.set(customer, { id: customer, object: "customer" });
      fake.owners.set(customer, null);
      if (cover === "pro") await givePro(a.page.id);
      else await giveAgency(a.userId);
      const state = (await (await domainCall("/api/page/domain", { cookie: a.cookie })).json()) as DomainState;
      expect(state, cover).toMatchObject({ allowed: true, pro: cover === "pro", agency: cover === "agency", plan: { active: true, status: "active", cancelAtPeriodEnd: false } });
      expect(await row("domain_plans", a.page.id), cover).toMatchObject({ status: "active" });
      const portal = await domainCall("/api/page/domain/plan/portal", { method: "POST", cookie: a.cookie });
      expect(portal.status, cover).toBe(200);
      expect(((await portal.json()) as { url: string }).url).toMatch(/^https:\/\/billing\.stripe\.test\//);
    }
    // Nothing at Stripe was cancelled or changed.
    expect(fake.requests.filter((r) => r.path.startsWith("/v1/subscriptions"))).toHaveLength(0);
  });
});

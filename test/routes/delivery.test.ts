import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { deliverMissed } from "../../src/worker/services/orders";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { today } from "../../src/worker/services/usage";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, callWith, checkout, connectEvent, mailEnv, orderOf, pdf, shop, type ProductBlock, type Shop } from "../fixtures/store";
import { ORIGIN } from "../helpers";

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

type Sent = { to: string; subject: string; text: string; html: string };
const mails = (sent: unknown[]) => sent as Sent[];

/** A buyer claims a free product from its sheet, with the given env; returns the response and the order's token. */
async function claim(e: Env, s: Shop, p: ProductBlock, email: string) {
  const res = await callWith(e, `/${s.handle}/p/${p.slug}/buy`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email }).toString(),
    cf: { country: "US" },
  } as RequestInit);
  const location = res.headers.get("location");
  return { res, token: location ? new URL(location, ORIGIN).searchParams.get("order") : null };
}
const ordersFor = async (blockId: string) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(blockId).first<{ n: number }>())!.n;

describe("free products", () => {
  it("are emailed once, with their links; the same email again within a day gets the same order and no new email", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null }, [pdf("zine.pdf")]);
    const { env: e, sent } = mailEnv();
    const first = await claim(e, s, p, "fan@example.com");
    expect(first.res.status).toBe(303);
    expect(mails(sent)).toHaveLength(1);
    expect(mails(sent)[0]).toMatchObject({ to: "fan@example.com", subject: "Your purchase from Rae Bakes" });
    expect(mails(sent)[0]!.text).toContain(`zine.pdf: ${ORIGIN}/d/${first.token}/${p.files[0]!.id}`);

    const again = await claim(e, s, p, " Fan@Example.com ");
    expect(again.res.status).toBe(303);
    expect(again.token).toBe(first.token);
    expect(mails(sent)).toHaveLength(1);
    expect(await ordersFor(p.id)).toBe(1);

    // Someone else gets their own.
    const other = await claim(e, s, p, "pal@example.com");
    expect(other.token).not.toBe(first.token);
    expect(mails(sent)).toHaveLength(2);
    // A day later, a claim is new again.
    await env.DB.prepare("UPDATE orders SET created_at = created_at - ? WHERE token = ?").bind(25 * 3_600_000, first.token).run();
    const later = await claim(e, s, p, "fan@example.com");
    expect(later.token).not.toBe(first.token);
    expect(mails(sent)).toHaveLength(3);
  });

  it("take at most 200 claims a page a day; repeat claims still get their order", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null });
    const { env: e, sent } = mailEnv();
    const kept = await claim(e, s, p, "early@example.com");
    expect(kept.res.status).toBe(303);
    await env.DB.prepare("UPDATE usage_counters SET count = 200 WHERE key = ? AND day = ?").bind(`free-claims:${s.pageId}`, today()).run();
    const refused = await claim(e, s, p, "late@example.com");
    expect(refused.res.status).toBe(429);
    expect((await refused.res.text()).replace(/&#39;/g, "'")).toContain("This page has had a lot of free claims today. Try again tomorrow.");
    expect(await ordersFor(p.id)).toBe(1);
    expect((await claim(e, s, p, "early@example.com")).token).toBe(kept.token);
    expect(sent).toHaveLength(1);
  });

  it("email one address at most 5 free claims a day, across every page; past that the order still shows, with no email", async () => {
    const { env: e, sent } = mailEnv();
    const [a, b] = [await shop({ seller: false }), await shop({ seller: false, displayName: "Kim Knits" })];
    const zines: [Shop, ProductBlock][] = [];
    for (const s of [a, b]) for (const n of [1, 2, 3]) zines.push([s, await addProduct(s, { title: `Free zine ${n}`, priceCents: null })]);
    const claims = [];
    for (const [s, p] of zines) claims.push(await claim(e, s, p, "target@example.com"));
    expect(claims.map((c) => c.res.status)).toEqual([303, 303, 303, 303, 303, 303]);
    expect(mails(sent).filter((m) => m.to === "target@example.com")).toHaveLength(5);
    // The sixth order is made, and its thank-you page shows it.
    const [s6, p6] = zines[5]!;
    const last = claims[5]!;
    expect(await env.DB.prepare("SELECT status, buyer_email FROM orders WHERE token = ?").bind(last.token).first()).toEqual({ status: "paid", buyer_email: "target@example.com" });
    const arrived = await callWith(e, `/${s6.handle}/thanks?order=${last.token}`, { cf: { country: "US" } } as RequestInit);
    const page = await callWith(e, arrived.headers.get("location")!, { headers: { cookie: arrived.headers.get("set-cookie")!.split(";")[0]! } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(p6.title);
    // The hourly sweep doesn't send it later either.
    expect(await deliverMissed(e, ORIGIN, Date.now() + 2 * 3_600_000)).toMatchObject({ sent: 0 });
    expect(mails(sent).filter((m) => m.to === "target@example.com")).toHaveLength(5);
    // Another address isn't held back.
    expect((await claim(e, b, p6, "someone@example.com")).res.status).toBe(303);
    expect(mails(sent).filter((m) => m.to === "someone@example.com")).toHaveLength(1);
  });

  it("leave the seller's note out of the email: it's on the thank-you page and in the buyer's purchases", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { kind: "service", title: "Free intro call", priceCents: null, serviceNote: "Book your time at https://cal.com/rae" }, []);
    const { env: e, sent } = mailEnv();
    const { res, token } = await claim(e, s, p, "fan@example.com");
    expect(res.status).toBe(303);
    const [mail] = mails(sent);
    expect(mail!.text).not.toContain("cal.com/rae");
    expect(mail!.html).not.toContain("cal.com/rae");
    expect(mail!.text).toContain("A note from Rae Bakes is waiting in your purchases.");
    expect(mail!.text).toContain(`${ORIGIN}/purchases`);
    const arrived = await callWith(e, `/${s.handle}/thanks?order=${token}`, { cf: { country: "US" } } as RequestInit);
    const page = await callWith(e, arrived.headers.get("location")!, { headers: { cookie: arrived.headers.get("set-cookie")!.split(";")[0]! } });
    expect(await page.text()).toContain("https://cal.com/rae");
  });
});

describe("the delivery email", () => {
  it("has a call's or a tip's note, and says where a physical product ships", async () => {
    const s = await shop();
    const { env: e, sent } = mailEnv();
    const call = await addProduct(s, { kind: "service", title: "Bread call", priceCents: 5000, serviceNote: "Book your time at https://cal.com/rae" }, []);
    const tip = await addProduct(s, { kind: "tip", title: "Tip jar", priceCents: undefined, pwyw: { minCents: 300, suggestedCents: [500] }, serviceNote: "Thanks for the tip!" }, []);
    const basket = await addProduct(s, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650 }, []);
    for (const [p, fields] of [
      [call, { policy: "1" }],
      [tip, { policy: "1", amount: "500" }],
      [basket, { policy: "1" }],
    ] as const) {
      const sessionId = await checkout(s, p, fields);
      fake.paySession(sessionId, { email: "buyer@example.com", state: "OR", shipping: { city: "Portland", state: "OR" } });
      expect((await connectEvent(e, "checkout.session.completed", structuredClone(fake.checkoutSessions.get(sessionId)!), s.account)).status).toBe(200);
      expect((await orderOf(sessionId))!.status).toBe("paid");
    }
    const [forCall, forTip, forBasket] = mails(sent);
    expect(forCall!.text).toContain("Bread call");
    expect(forCall!.text).toContain("Book your time at https://cal.com/rae");
    expect(forTip!.text).toContain("Thanks for the tip!");
    expect(forBasket!.text).toContain("Banneton");
    expect(forBasket!.text).toContain("The seller will ship it to Portland, OR.");
    expect(forBasket!.html).toContain("The seller will ship it to Portland, OR.");
    for (const m of [forCall, forTip, forBasket]) {
      expect(m!.subject).toBe("Your purchase from Rae Bakes");
      expect(m!.text).toContain(`${ORIGIN}/purchases`);
      expect(m!.text).not.toContain("/d/");
    }
  });
});

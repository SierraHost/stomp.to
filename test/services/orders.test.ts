import { createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { sweepStore } from "../../src/worker/services/downloads";
import { keepOrdersForPage } from "../../src/worker/services/orders";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, checkout, connectEvent, mailEnv, orderOf, pdf, shop, type ProductBlock, type Shop } from "../fixtures/store";
import { call, ORIGIN } from "../helpers";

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

const DAY = 86_400_000;
type Sent = { to: string; subject: string; text: string; html: string };

/** A paid order for the product, recorded as Stripe's webhook does. */
async function bought(s: Shop, p: ProductBlock, email = "buyer@example.com") {
  const sessionId = await checkout(s, p);
  fake.paySession(sessionId, { email });
  const { env: e } = mailEnv();
  expect((await connectEvent(e, "checkout.session.completed", structuredClone(fake.checkoutSessions.get(sessionId)!), s.account)).status).toBe(200);
  return (await orderOf(sessionId))!;
}

const keepUntil = async (id: string) => (await env.DB.prepare("SELECT keep_until FROM orders WHERE id = ?").bind(id).first<{ keep_until: number | null }>())!.keep_until;
const keysOf = async (orderId: string) => (await env.DB.prepare("SELECT file_key FROM order_files WHERE order_id = ?").bind(orderId).all<{ file_key: string }>()).results.map((r) => r.file_key);

describe("keepOrdersForPage", () => {
  it("keeps a page's orders for 12 months and tells each buyer once, with the date", async () => {
    const s = await shop();
    const guide = await addProduct(s);
    const zine = await addProduct(s);
    const a1 = await bought(s, guide, "ann@example.com");
    const a2 = await bought(s, zine, "ann@example.com");
    const b = await bought(s, guide, "bo@example.com");
    // A checkout nobody paid for, and a refunded sale: their buyers have nothing to keep.
    const open = (await orderOf(await checkout(s, guide)))!;
    const refunded = await bought(s, guide, "cy@example.com");
    await env.DB.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").bind(refunded.id).run();

    const { env: e, sent } = mailEnv();
    const before = Date.now();
    await keepOrdersForPage(e, s.pageId, ORIGIN);
    for (const o of [a1, a2, b, open, refunded]) {
      const until = await keepUntil(o.id);
      expect(until).toBeGreaterThanOrEqual(before + 365 * DAY);
      expect(until).toBeLessThan(Date.now() + 365 * DAY + 1000);
    }
    const mails = sent as Sent[];
    expect(mails.map((m) => m.to).sort()).toEqual(["ann@example.com", "bo@example.com"]);
    const date = new Date((await keepUntil(a1.id))!).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    for (const m of mails) {
      expect(m.text).toContain(`Rae Bakes closed their page. Your downloads work until ${date}.`);
      expect(m.html).toContain(`Rae Bakes closed their page. Your downloads work until ${date}.`);
      expect(m.text).toContain("/purchases");
    }

    // Called again: nothing new, and nobody hears twice.
    const first = await keepUntil(a1.id);
    await keepOrdersForPage(e, s.pageId, ORIGIN);
    expect(await keepUntil(a1.id)).toBe(first);
    expect(sent).toHaveLength(2);
  });

  it("leaves other pages' orders alone", async () => {
    const s = await shop();
    const other = await shop({ displayName: "Theo" });
    const p = await addProduct(other);
    const o = await bought(other, p);
    const { env: e } = mailEnv();
    await keepOrdersForPage(e, s.pageId, ORIGIN);
    expect(await keepUntil(o.id)).toBeNull();
  });
});

describe("the store's daily sweep", () => {
  it("deletes download logs after 180 days", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const o = await bought(s, p);
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO downloads (order_id, file_key, at) VALUES (?, 'old', ?)").bind(o.id, now - 181 * DAY),
      env.DB.prepare("INSERT INTO downloads (order_id, file_key, at) VALUES (?, 'recent', ?)").bind(o.id, now - 179 * DAY),
    ]);
    await sweepStore(env, now);
    expect((await env.DB.prepare("SELECT file_key FROM downloads WHERE order_id = ?").bind(o.id).all()).results).toEqual([{ file_key: "recent" }]);
  });

  it("deletes a file only once every order holding it is past its 12 months and its product is gone", async () => {
    const s = await shop();
    const p = await addProduct(s, {}, [pdf("guide.pdf")]);
    const o = await bought(s, p);
    const [key] = await keysOf(o.id);
    const later = Date.now() + 366 * DAY;

    // The page is live (nobody set keep_until): nothing goes.
    await sweepStore(env, later);
    expect(await env.FILES.head(key!)).not.toBeNull();

    // The seller deletes the product (it's kept for its buyer) and closes the page.
    expect((await call(`/api/page/blocks/${p.id}`, { method: "DELETE", cookie: s.cookie })).status).toBe(200);
    const { env: e } = mailEnv();
    await keepOrdersForPage(e, s.pageId, ORIGIN);
    // The product block is still there: its file stays, even past the date.
    await sweepStore(env, later);
    expect(await env.FILES.head(key!)).not.toBeNull();

    await env.DB.prepare("DELETE FROM pages WHERE id = ?").bind(s.pageId).run();
    // Inside the 12 months the buyer still downloads it.
    await sweepStore(env);
    expect(await env.FILES.head(key!)).not.toBeNull();
    expect((await call(`/d/${o.token}/${p.files[0]!.id}`)).status).toBe(200);
    // An order holding it with no end date (its page is live) keeps it too.
    await env.DB.prepare("UPDATE orders SET keep_until = NULL WHERE id = ?").bind(o.id).run();
    await sweepStore(env, later);
    expect(await env.FILES.head(key!)).not.toBeNull();

    await env.DB.prepare("UPDATE orders SET keep_until = ? WHERE id = ?").bind(Date.now() - 1000, o.id).run();
    const swept = await sweepStore(env, later);
    expect(swept.files).toBeGreaterThanOrEqual(1);
    expect(await env.FILES.head(key!)).toBeNull();
    expect(await keysOf(o.id)).toEqual([]);
    // The order itself stays as the record of the sale, and its link says so.
    expect((await orderOf(o.checkout_session_id))!.status).toBe("paid");
    expect((await call(`/d/${o.token}/${p.files[0]!.id}`)).status).toBe(410);
  });

  it("keeps a file while any order holding it is inside its 12 months", async () => {
    const s = await shop();
    const p = await addProduct(s, {}, [pdf("guide.pdf")]);
    const early = await bought(s, p);
    const late = await bought(s, p, "late@example.com");
    const [key] = await keysOf(early.id);
    expect(await keysOf(late.id)).toEqual([key]);
    await keepOrdersForPage(mailEnv().env, s.pageId, ORIGIN);
    await env.DB.prepare("DELETE FROM pages WHERE id = ?").bind(s.pageId).run();
    // One buyer's 12 months are over, the other's aren't.
    await env.DB.prepare("UPDATE orders SET keep_until = ? WHERE id = ?").bind(Date.now() - 1000, early.id).run();
    await sweepStore(env);
    expect(await env.FILES.head(key!)).not.toBeNull();
    expect((await call(`/d/${late.token}/${p.files[0]!.id}`)).status).toBe(200);
  });

  it("runs every day with the other housekeeping", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const o = await bought(s, p);
    await env.DB.prepare("INSERT INTO downloads (order_id, file_key, at) VALUES (?, 'old', ?)").bind(o.id, Date.now() - 200 * DAY).run();
    await worker.scheduled!(createScheduledController({ cron: "17 4 * * *" }), env);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM downloads WHERE order_id = ?").bind(o.id).first())).toEqual({ n: 0 });
  });
});

describe("the delivery email's links", () => {
  it("use the address the request came to", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const sessionId = await checkout(s, p);
    fake.paySession(sessionId);
    const { env: e, sent } = mailEnv();
    await connectEvent(e, "checkout.session.completed", structuredClone(fake.checkoutSessions.get(sessionId)!), s.account);
    expect((sent as Sent[])[0]!.text).toContain(`${ORIGIN}/d/`);
  });
});

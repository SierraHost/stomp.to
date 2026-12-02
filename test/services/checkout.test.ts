import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { proOn } from "../../src/worker/billing/stripe";
import { buy, feeCents, OUTSIDE_US, PRO_GRACE_MS, type ProductView, recordPaidSession } from "../../src/worker/services/checkout";
import * as svc from "../../src/worker/services/pages";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { call, db, signIn, uniqueHandle } from "../helpers";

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

describe("the site's fee", () => {
  it("is its percent of what the buyer pays for, rounded to the nearest cent", () => {
    expect(feeCents(1200, 4)).toBe(48);
    expect(feeCents(1234, 4)).toBe(49);
    expect(feeCents(1262, 4)).toBe(50);
    expect(feeCents(50, 4)).toBe(2);
    expect(feeCents(999_999, 4)).toBe(40_000);
    expect(feeCents(1000, 2.5)).toBe(25);
    expect(feeCents(1200, 0)).toBe(0);
  });
});

describe("Pro and a late renewal", () => {
  const DAY = 86_400_000;
  const now = Date.UTC(2027, 0, 10, 12);

  it("stays on for 3 days past the period's end while the plan is active or trialing, then the fee is back", () => {
    expect(PRO_GRACE_MS).toBe(3 * DAY);
    for (const status of ["active", "trialing"]) {
      expect(proOn({ status, currentPeriodEnd: now + DAY }, now)).toBe(true);
      // The renewal's webhook is late: Stripe's retries and redelivery fit inside the 3 days.
      expect(proOn({ status, currentPeriodEnd: now - 1 }, now)).toBe(true);
      expect(proOn({ status, currentPeriodEnd: now - 3 * DAY + 1 }, now)).toBe(true);
      expect(proOn({ status, currentPeriodEnd: now - 3 * DAY }, now)).toBe(false);
      expect(proOn({ status, currentPeriodEnd: null }, now)).toBe(false);
    }
  });

  it("is off at once when the renewal failed (past due, unpaid) or the plan ended", () => {
    for (const status of ["past_due", "unpaid", "canceled", "incomplete", "incomplete_expired"]) {
      expect(proOn({ status, currentPeriodEnd: now + DAY }, now)).toBe(false);
      expect(proOn({ status, currentPeriodEnd: now - 1 }, now)).toBe(false);
    }
    expect(proOn(null, now)).toBe(false);
  });
});

/** A page with a connected account and a $12 download, and an open checkout for it (with a code, if given). */
async function openCheckout(code?: { code: string; cents: number }) {
  const cookie = await signIn(`${uniqueHandle("own")}@example.com`);
  const handle = uniqueHandle("rec");
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as { id: string };
  await env.DB.prepare("INSERT INTO stripe_accounts (page_id, account_id, can_sell, details_submitted, updated_at) VALUES (?, ?, 1, 1, ?)").bind(page.id, `acct_${page.id}`, Date.now()).run();
  const added = (await (await call("/api/page/blocks", { method: "POST", cookie, json: { type: "product", kind: "download", title: "Guide", priceCents: 1200 } })).json()) as { blocks: { id: string; slug: string }[] };
  const product = added.blocks[0]!;
  const bytes = new TextEncoder().encode("%PDF-1.7 guide");
  await call(`/api/page/blocks/${product.id}/files`, { method: "POST", cookie, headers: { "content-type": "application/pdf", "x-file-name": "guide.pdf", "content-length": String(bytes.byteLength) }, body: bytes });
  if (code) expect((await call("/api/page/store/discounts", { method: "POST", cookie, json: code })).status).toBe(200);
  const body = new URLSearchParams({ policy: "1", ...(code && { code: code.code }) }).toString();
  const res = await call(`/${handle}/p/${product.slug}/buy`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, cf: { country: "US" } } as RequestInit);
  expect(res.status).toBe(303);
  const sessionId = new URL(res.headers.get("location")!).pathname.split("/").pop()!;
  return { cookie, pageId: page.id, blockId: product.id, sessionId };
}

const counts = async (orderId: string) => ({
  files: (await env.DB.prepare("SELECT COUNT(*) AS n FROM order_files WHERE order_id = ?").bind(orderId).first<{ n: number }>())!.n,
  // Today's sales in Texas (other tests may sell there too, so compare before and after).
  texas: (await env.DB.prepare("SELECT count FROM state_totals WHERE state = 'TX' AND day = ?").bind(new Date().toISOString().slice(0, 10)).first<{ count: number }>())?.count ?? 0,
});

describe("recordPaidSession", () => {
  it("knows nothing of a session stomp.to didn't make, nor of a free order (those open only by their token)", async () => {
    expect(await recordPaidSession(env, "cs_test_unknown")).toBeNull();
    const freeId = `ord_${uniqueHandle("free")}`;
    await env.DB.prepare(
      "INSERT INTO orders (id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, '', '{}', 'f@example.com', 0, 'paid', ?, ?, ?)",
    ).bind(freeId, `free_${freeId}`, `tok_${freeId}`, Date.now()).run();
    expect(await recordPaidSession(env, `free_${freeId}`)).toBeNull();
    expect(fake.requests).toHaveLength(0);
  });

  it("leaves an unpaid order open, and records a paid one exactly once however often it's asked", async () => {
    const o = await openCheckout({ code: "TWOOFF", cents: 200 });
    const open = (await recordPaidSession(env, o.sessionId))?.order;
    expect(open).toMatchObject({ status: "open", checkoutSessionId: o.sessionId });
    // Stripe is asked on the seller's account.
    expect(fake.requests.at(-1)).toMatchObject({ method: "GET", path: `/v1/checkout/sessions/${o.sessionId}`, account: `acct_${o.pageId}` });

    fake.paySession(o.sessionId, { email: "b@example.com", country: "US", state: "TX" });
    const before = (await counts(open!.id)).texas;
    // The thank-you page and the webhook can arrive at once.
    const calls = await Promise.all([recordPaidSession(env, o.sessionId), recordPaidSession(env, o.sessionId), recordPaidSession(env, o.sessionId)]);
    const [a, b, c] = calls.map((r) => r!.order);
    expect(a).toMatchObject({ status: "paid", buyerEmail: "b@example.com", amountCents: 1000, feeCents: 40, billingState: "TX" });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    // Exactly one of them recorded it (and so sends the delivery email).
    expect(calls.filter((r) => r!.transitioned)).toHaveLength(1);
    expect(await counts(open!.id)).toEqual({ files: 1, texas: before + 1 });
    // The code is used once, not once per call.
    expect(await env.DB.prepare("SELECT uses FROM discount_codes WHERE page_id = ? AND code = 'TWOOFF'").bind(o.pageId).first()).toEqual({ uses: 1 });
    // Once paid, it doesn't ask Stripe again.
    const asked = fake.requests.length;
    expect(await recordPaidSession(env, o.sessionId)).toEqual({ order: a, transitioned: false });
    expect(fake.requests).toHaveLength(asked);
    expect(await counts(open!.id)).toEqual({ files: 1, texas: before + 1 });
  });

  it("delivers the files the product has when it's paid, and keeps them if the product is gone", async () => {
    const o = await openCheckout();
    // The seller adds a file while the buyer is on Stripe's page.
    const bytes = new TextEncoder().encode("%PDF-1.7 bonus");
    await call(`/api/page/blocks/${o.blockId}/files`, { method: "POST", cookie: o.cookie, headers: { "content-type": "application/pdf", "x-file-name": "bonus.pdf", "content-length": String(bytes.byteLength) }, body: bytes });
    fake.paySession(o.sessionId);
    const paid = (await recordPaidSession(env, o.sessionId))!.order;
    const names = (await env.DB.prepare("SELECT name FROM order_files WHERE order_id = ? ORDER BY name").bind(paid.id).all<{ name: string }>()).results.map((r) => r.name);
    expect(names).toEqual(["bonus.pdf", "guide.pdf"]);

    // A product removed during checkout (with its page) still delivers what it had when checkout started.
    const again = await openCheckout();
    await env.DB.prepare("DELETE FROM blocks WHERE id = ?").bind(again.blockId).run();
    fake.paySession(again.sessionId);
    const kept = (await recordPaidSession(env, again.sessionId))!.order;
    expect(kept.status).toBe("paid");
    expect((await env.DB.prepare("SELECT name FROM order_files WHERE order_id = ?").bind(kept.id).all<{ name: string }>()).results).toEqual([{ name: "guide.pdf" }]);
  });

  it("doesn't turn an order back into a sale if it changed while Stripe was answering (say the webhook recorded a refund)", async () => {
    const o = await openCheckout();
    fake.paySession(o.sessionId);
    setStripeFetch(async (input, init) => {
      if (new URL(new Request(input, init).url).pathname.startsWith("/v1/checkout/sessions/")) {
        await env.DB.prepare("UPDATE orders SET status = 'refunded' WHERE checkout_session_id = ?").bind(o.sessionId).run();
      }
      return fake.fetch(input, init);
    });
    const { order, transitioned } = (await recordPaidSession(env, o.sessionId))!;
    expect(order.status).toBe("refunded");
    expect(transitioned).toBe(false);
    expect((await counts(order.id)).files).toBe(0);
  });

  it("refunds outside the US only once, even when asked at the same moment", async () => {
    const o = await openCheckout();
    fake.paySession(o.sessionId, { country: "MX" });
    const calls = await Promise.all([recordPaidSession(env, o.sessionId), recordPaidSession(env, o.sessionId)]);
    const [a, b] = calls.map((r) => r!.order);
    expect(a!.status).toBe("refunded");
    expect(b!.status).toBe("refunded");
    expect(calls.filter((r) => r!.transitioned)).toHaveLength(1);
    const charge = [...fake.charges.values()].find((ch) => ch.payment_intent === a!.paymentIntentId)!;
    expect(charge.amount_refunded).toBe(1200);
    // stomp.to's 4% goes back too.
    expect(fake.applicationFees.get(charge.application_fee!)!.amount_refunded).toBe(48);
    expect((await counts(a!.id)).files).toBe(0);
  });
});

describe("buy", () => {
  it("refuses a paid product to a buyer outside the US whoever calls it, before Stripe", async () => {
    const o = await openCheckout();
    const asked = fake.requests.length;
    const page = await svc.getPageById(db(), o.pageId);
    const product = page.blocks.find((b): b is ProductView => b.type === "product" && b.id === o.blockId)!;
    for (const country of ["DE", ""]) {
      await expect(buy(env, { page, product, fields: { policy: "1" }, country, origin: "https://stomp.test" })).rejects.toThrow(OUTSIDE_US);
    }
    expect(fake.requests).toHaveLength(asked);
  });
});

describe("a file removed while a buyer is on Stripe's page", () => {
  const productOf = async (o: { pageId: string; blockId: string }) => (await svc.getPageById(db(), o.pageId)).blocks.find((b): b is ProductView => b.type === "product" && b.id === o.blockId)!;
  const snapshotKey = async (sessionId: string) =>
    (JSON.parse((await env.DB.prepare("SELECT product_json FROM orders WHERE checkout_session_id = ?").bind(sessionId).first<{ product_json: string }>())!.product_json) as { files: { key: string }[] }).files[0]!.key;
  const removeFile = (o: { cookie: string; blockId: string }, fileId: string) => call(`/api/page/blocks/${o.blockId}/files/${fileId}`, { method: "DELETE", cookie: o.cookie });

  it("still reaches that buyer when they pay: it's kept in FILES, and delivered with the order", async () => {
    const o = await openCheckout();
    const file = (await productOf(o)).files[0]!;
    const key = await snapshotKey(o.sessionId);
    // The seller takes the product's only file off while the buyer pays.
    expect((await removeFile(o, file.id)).status).toBe(200);
    expect((await productOf(o)).files).toEqual([]);
    expect(await env.FILES.head(key)).not.toBeNull();
    fake.paySession(o.sessionId);
    const paid = (await recordPaidSession(env, o.sessionId))!.order;
    expect((await env.DB.prepare("SELECT file_id, file_key FROM order_files WHERE order_id = ?").bind(paid.id).all()).results).toEqual([{ file_id: file.id, file_key: key }]);
    const res = await call(`/d/${paid.token}/${file.id}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("%PDF-1.7 guide");
  });

  it("goes from FILES once no checkout could still deliver it", async () => {
    const o = await openCheckout();
    const file = (await productOf(o)).files[0]!;
    const key = await snapshotKey(o.sessionId);
    expect((await removeFile(o, file.id)).status).toBe(200);
    // Nobody pays: the checkout runs out.
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE checkout_session_id = ?").bind(Date.now() - 2 * 3_600_000, o.sessionId).run();
    const bytes = new TextEncoder().encode("%PDF-1.7 two");
    await call(`/api/page/blocks/${o.blockId}/files`, { method: "POST", cookie: o.cookie, headers: { "content-type": "application/pdf", "x-file-name": "two.pdf", "content-length": String(bytes.byteLength) }, body: bytes });
    // The next file the seller removes takes the kept one with it.
    expect((await removeFile(o, (await productOf(o)).files[0]!.id)).status).toBe(200);
    expect(await env.FILES.head(key)).toBeNull();
    const data = JSON.parse((await env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(o.blockId).first<{ data_json: string }>())!.data_json);
    expect(data.removedFiles).toBeUndefined();
  });
});

describe("open checkouts and the seller's product", () => {
  it("a product with only an old open checkout is retired, not deleted, and counts nothing as sold", async () => {
    const o = await openCheckout();
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE checkout_session_id = ?").bind(Date.now() - 2 * 3_600_000, o.sessionId).run();
    const page = await svc.getPageById(db(), o.pageId);
    expect(page.blocks.find((b) => b.id === o.blockId)).toMatchObject({ sold: 0 });
    expect((await call(`/api/page/blocks/${o.blockId}`, { method: "DELETE", cookie: o.cookie })).status).toBe(200);
    // Someone may still finish paying on Stripe's page; the product stays for them.
    const row = await env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(o.blockId).first<{ data_json: string }>();
    expect(JSON.parse(row!.data_json)).toMatchObject({ retired: true });
  });
});

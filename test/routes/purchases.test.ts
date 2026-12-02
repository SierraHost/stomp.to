import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/auth/crypto";
import type { Env } from "../../src/worker/env";
import { keepOrdersForPage } from "../../src/worker/services/orders";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, callWith, checkout, connectEvent, mailEnv, orderById, paidOrder, pdf, shop, type ProductBlock, type Shop } from "../fixtures/store";
import { call, ORIGIN, uniqueHandle } from "../helpers";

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

const SENT = "If you've bought anything with that email, a code is on its way.";
const MINUTE = 60_000;
type Sent = { to: string; subject: string; text: string; html: string; from: { email: string } };
const to = (sent: unknown[], email: string) => (sent as Sent[]).filter((m) => m.to === email);
const buyer = () => `${uniqueHandle("fan")}@example.com`;
const decode = (html: string) => html.replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"');

/** A form post from our own pages, with an optional cookie; waits for work done after the answer (the code email). */
function post(e: Env, path: string, fields: Record<string, string>, cookie?: string) {
  return callWith(e, path, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...(cookie && { cookie }) },
    body: new URLSearchParams(fields).toString(),
  });
}
const page = (e: Env, cookie?: string) => callWith(e, "/purchases", { headers: cookie ? { cookie } : {} });

/** Claims a free product from its sheet as `email`. */
async function claimFree(s: Shop, p: ProductBlock, email: string) {
  const res = await call(`/${s.handle}/p/${p.slug}/buy`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email }).toString(),
    cf: { country: "US" },
  } as RequestInit);
  expect(res.status).toBe(303);
  const token = new URL(res.headers.get("location")!, ORIGIN).searchParams.get("order")!;
  return (await env.DB.prepare("SELECT * FROM orders WHERE token = ?").bind(token).first<{ id: string; token: string }>())!;
}

/** Asks for a code as `email` and returns the code from the email (null when none was sent). */
async function askCode(e: Env, sent: unknown[], email: string): Promise<string | null> {
  const before = to(sent, email).length;
  const res = await post(e, "/purchases", { email });
  expect(res.status).toBe(200);
  expect(decode(await res.text())).toContain(SENT);
  const mails = to(sent, email);
  if (mails.length === before) return null;
  return /\b(\d{6})\b/.exec(mails.at(-1)!.text)![1]!;
}

/** Signs in to the library with the emailed code; returns the cookie. */
async function signInWith(e: Env, sent: unknown[], email: string): Promise<string> {
  const code = (await askCode(e, sent, email))!;
  const res = await post(e, "/purchases/code", { email, code });
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/purchases");
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

describe("the purchases library", () => {
  it("doesn't exist while the store is off", async () => {
    setStoreEnabledForTests(false);
    const { env: e } = mailEnv();
    expect((await page(e)).status).toBe(404);
    expect((await post(e, "/purchases", { email: "fan@example.com" })).status).toBe(404);
    expect((await post(e, "/purchases/code", { email: "fan@example.com", code: "123456" })).status).toBe(404);
    expect((await post(e, "/purchases/signout", {})).status).toBe(404);
  });

  it("asks for an email, privately: never indexed, cached or sent on as a referrer, and it works without script", async () => {
    const { env: e } = mailEnv();
    const res = await page(e);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const html = await res.text();
    expect(html).toContain('<meta name="robots" content="noindex');
    expect(html).toMatch(/<form method="post" action="\/purchases">/);
    expect(html).toContain('name="email"');
    // Readable view-source (prettyHtml).
    expect(html.split("\n").length).toBeGreaterThan(20);
  });

  it("emails a six-digit code only to an email that bought something, and answers the same either way", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null }, [pdf("zine.pdf")]);
    const email = buyer();
    await claimFree(s, p, email);
    const { env: e, sent } = mailEnv();
    const code = await askCode(e, sent, email);
    expect(code).toMatch(/^\d{6}$/);
    const [mail] = to(sent, email);
    expect(mail!.from.email).toBe("login@example.com");
    expect(mail!.text).toContain(`${ORIGIN}/purchases`);
    expect(mail!.text).toContain("15 minutes");
    // Stored only as a hash, salted with the email; good for 15 minutes.
    const rows = (await env.DB.prepare("SELECT code_hash, expires_at FROM purchase_codes WHERE email = ?").bind(email).all<{ code_hash: string; expires_at: number }>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code_hash).not.toContain(code!);
    expect(rows[0]!.code_hash).not.toBe(await sha256Hex(code!));
    expect(rows[0]!.expires_at).toBeGreaterThan(Date.now() + 14 * MINUTE);
    expect(rows[0]!.expires_at).toBeLessThanOrEqual(Date.now() + 15 * MINUTE);

    // Nobody bought anything with this one: the same answer, and no email.
    const stranger = buyer();
    expect(await askCode(e, sent, stranger)).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_codes WHERE email = ?").bind(stranger).first<{ n: number }>())!.n).toBe(0);
  });

  it("sends no code for a checkout that was never paid or whose payment failed", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const email = buyer();
    const sessionId = await checkout(s, p);
    await env.DB.prepare("UPDATE orders SET buyer_email = ? WHERE checkout_session_id = ?").bind(email, sessionId).run();
    const { env: e, sent } = mailEnv();
    expect(await askCode(e, sent, email)).toBeNull();
    await env.DB.prepare("UPDATE orders SET status = 'failed' WHERE checkout_session_id = ?").bind(sessionId).run();
    expect(await askCode(e, sent, email)).toBeNull();
  });

  it("sends at most 3 codes an email an hour", async () => {
    const s = await shop({ seller: false });
    const email = buyer();
    await claimFree(s, await addProduct(s, { title: "Free zine", priceCents: null }), email);
    const { env: e, sent } = mailEnv();
    for (let i = 0; i < 3; i++) expect(await askCode(e, sent, email)).not.toBeNull();
    expect(await askCode(e, sent, email)).toBeNull();
    expect(to(sent, email)).toHaveLength(3);
    await env.DB.prepare("UPDATE purchase_codes SET created_at = created_at - ? WHERE email = ?").bind(61 * MINUTE, email).run();
    expect(await askCode(e, sent, email)).not.toBeNull();
  });

  it("opens the library with the right code, in a 24-hour cookie on /purchases only; signing out ends it", async () => {
    const s = await shop({ seller: false });
    const email = buyer();
    await claimFree(s, await addProduct(s, { title: "Free zine", priceCents: null }), email);
    const { env: e, sent } = mailEnv();
    const code = (await askCode(e, sent, email))!;
    const res = await post(e, "/purchases/code", { email: email.toUpperCase(), code });
    expect(res.status).toBe(303);
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^stomp_purchases=[^;]{30,};/);
    expect(setCookie).toContain("Max-Age=86400");
    expect(setCookie).toContain("Path=/purchases");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    // Neither the email nor the token ever goes in an address.
    expect(res.headers.get("location")).toBe("/purchases");
    const cookie = setCookie.split(";")[0]!;
    const token = cookie.split("=")[1]!;
    const row = await env.DB.prepare("SELECT token_hash, email, expires_at FROM purchase_sessions WHERE email = ?").bind(email).first<{ token_hash: string; expires_at: number }>();
    expect(row!.token_hash).toBe(await sha256Hex(token));
    expect(row!.expires_at).toBeGreaterThan(Date.now() + 23 * 60 * MINUTE);

    const list = await page(e, cookie);
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("private, no-store");
    expect(list.headers.get("referrer-policy")).toBe("no-referrer");
    const html = decode(await list.text());
    expect(html).toContain("Free zine");
    expect(html).toContain(email);

    // A code works once.
    expect((await post(e, "/purchases/code", { email, code })).status).toBe(400);

    const out = await post(e, "/purchases/signout", {}, cookie);
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/purchases");
    expect(out.headers.get("set-cookie")).toMatch(/stomp_purchases=;.*Max-Age=0/);
    expect(await env.DB.prepare("SELECT 1 FROM purchase_sessions WHERE email = ?").bind(email).first()).toBeNull();
    const after = decode(await (await page(e, cookie)).text());
    expect(after).not.toContain("Free zine");
    expect(after).toContain('name="email"');
  });

  it("forgets a session after 24 hours", async () => {
    const s = await shop({ seller: false });
    const email = buyer();
    await claimFree(s, await addProduct(s, { title: "Free zine", priceCents: null }), email);
    const { env: e, sent } = mailEnv();
    const cookie = await signInWith(e, sent, email);
    await env.DB.prepare("UPDATE purchase_sessions SET expires_at = ? WHERE email = ?").bind(Date.now() - 1000, email).run();
    const html = decode(await (await page(e, cookie)).text());
    expect(html).not.toContain("Free zine");
    expect(html).toContain('name="email"');
  });

  it("refuses a wrong code, kills a code after 5 tries, and lets a code go after 15 minutes", async () => {
    const s = await shop({ seller: false });
    const email = buyer();
    await claimFree(s, await addProduct(s, { title: "Free zine", priceCents: null }), email);
    const { env: e, sent } = mailEnv();
    const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

    // Four wrong tries, then the right one: the fifth try still counts.
    let code = (await askCode(e, sent, email))!;
    for (let i = 0; i < 4; i++) {
      const res = await post(e, "/purchases/code", { email, code: wrong(code) });
      expect(res.status).toBe(400);
      expect(decode(await res.text())).toContain("That code isn't right");
    }
    expect((await post(e, "/purchases/code", { email, code })).status).toBe(303);

    // Five wrong tries: the right code is dead.
    code = (await askCode(e, sent, email))!;
    for (let i = 0; i < 5; i++) expect((await post(e, "/purchases/code", { email, code: wrong(code) })).status).toBe(400);
    expect((await post(e, "/purchases/code", { email, code })).status).toBe(400);

    // Expired.
    code = (await askCode(e, sent, email))!;
    await env.DB.prepare("UPDATE purchase_codes SET expires_at = ? WHERE email = ?").bind(Date.now() - 1000, email).run();
    expect((await post(e, "/purchases/code", { email, code })).status).toBe(400);
  });

  it("offers hello@ to reach a seller who doesn't take messages, instead of a link to a closed form", async () => {
    const email = buyer();
    const { env: e, sent } = mailEnv();
    const s = await shop();
    const guide = await addProduct(s, { title: "Bread guide" }, [pdf("guide.pdf")]);
    await paidOrder(fake, s, guide, { buyer: { email } });
    expect((await call("/api/page/visitors", { method: "PUT", cookie: s.cookie, json: { allowMessages: false } })).status).toBe(200);
    expect((await call(`/${s.handle}/message`)).status).toBe(404);
    const html = decode(await (await page(e, await signInWith(e, sent, email))).text());
    expect(html).not.toContain(`href="/${s.handle}/message"`);
    expect(html).not.toContain("Contact the seller");
    expect(html).toContain("To reach the seller, email");
    expect(html).toContain('href="mailto:hello@example.com"');
  });

  it("lists every purchase of the email, from every seller, newest first, with what each one needs", async () => {
    const email = buyer();
    const { env: e, sent } = mailEnv();
    const rae = await shop();
    const juno = await shop({ displayName: "Juno Prints" });
    const guide = await addProduct(rae, { title: "Bread guide" }, [pdf("guide.pdf")]);
    const call_ = await addProduct(rae, { kind: "service", title: "Bread call", priceCents: 5000, serviceNote: "Book your time at https://cal.com/rae" }, []);
    const basket = await addProduct(juno, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650 }, []);
    const poster = await addProduct(juno, { title: "Poster file" }, [pdf("poster.pdf")]);
    const refundMe = await addProduct(rae, { title: "Rye guide" }, [pdf("rye.pdf")]);

    const g = await paidOrder(fake, rae, guide, { buyer: { email } });
    const c = await paidOrder(fake, rae, call_, { buyer: { email } });
    const b = await paidOrder(fake, juno, basket, { buyer: { email } });
    const r = await paidOrder(fake, rae, refundMe, { buyer: { email } });
    expect((await connectEvent(e, "charge.refunded", fake.refundCharge(r.chargeId), rae.account)).status).toBe(200);
    const pst = await paidOrder(fake, juno, poster, { buyer: { email } });
    // Someone else's order isn't listed.
    await paidOrder(fake, rae, guide, { buyer: { email: buyer() } });
    // Oldest first in time: the guide, the call, the basket, the rye guide, the poster.
    const times = [g, c, b, r, pst].map((x, i) => [x.order.id, Date.now() - (10 - i) * 86_400_000] as const);
    for (const [id, at] of times) await env.DB.prepare("UPDATE orders SET created_at = ? WHERE id = ?").bind(at, id).run();
    const shippedAt = Date.UTC(2026, 10, 20, 12);
    await env.DB.prepare("UPDATE orders SET shipped_at = ? WHERE id = ?").bind(shippedAt, b.order.id).run();
    // Juno closes their page: the poster's downloads last 12 months.
    await keepOrdersForPage(mailEnv().env, juno.pageId, ORIGIN);
    const keepUntil = (await orderById(pst.order.id))!.keep_until!;

    const cookie = await signInWith(e, sent, email);
    const html = decode(await (await page(e, cookie)).text());
    const at = (text: string) => html.indexOf(text);
    for (const title of ["Poster file", "Rye guide", "Banneton", "Bread call", "Bread guide"]) expect(at(title)).toBeGreaterThan(-1);
    expect(at("Poster file")).toBeLessThan(at("Rye guide"));
    expect(at("Rye guide")).toBeLessThan(at("Banneton"));
    expect(at("Banneton")).toBeLessThan(at("Bread call"));
    expect(at("Bread call")).toBeLessThan(at("Bread guide"));

    // Sellers by name, linked to their pages, with a way to reach them.
    expect(html).toContain(`<a href="/${rae.handle}">Rae Bakes</a>`);
    expect(html).toContain(`<a href="/${juno.handle}">Juno Prints</a>`);
    expect(html).toContain(`href="/${rae.handle}/message"`);
    expect(html).toContain(`href="/${juno.handle}/message"`);
    expect(html).toContain("Contact the seller");
    // Amounts and dates.
    expect(html).toContain("$12.00");
    expect(html).toContain("$50.00");
    // Downloads for paid orders whose downloads are on; none for the refunded one.
    expect(html).toContain(`href="/d/${g.order.token}/${guide.files[0]!.id}"`);
    expect(html).toContain(`href="/d/${pst.order.token}/${poster.files[0]!.id}"`);
    expect(html).not.toContain(`/d/${r.order.token}/`);
    expect(html).toContain("Refunded");
    // The call's note, with its link.
    expect(html).toContain('href="https://cal.com/rae"');
    // The basket shipped.
    expect(html).toContain("Shipped on November 20, 2026");
    // The closed page's order keeps its downloads until a date.
    const until = new Date(keepUntil).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    expect(html).toContain(`Downloads until ${until}`);
    // Nobody else's order.
    expect((html.match(/Bread guide/g) ?? []).length).toBe(1);
  });

  it("goes slowly for one visitor: the visitor limit applies to the email and code steps", async () => {
    const calls: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => (calls.push(key), { success: false }) } as unknown as RateLimit;
    const { env: e } = mailEnv({ VISITOR_LIMITER: limiter });
    const ip = { "cf-connecting-ip": "203.0.113.9" };
    const ask = await callWith(e, "/purchases", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...ip }, body: "email=fan%40example.com" });
    expect(ask.status).toBe(429);
    const code = await callWith(e, "/purchases/code", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...ip }, body: "email=fan%40example.com&code=123456" });
    expect(code.status).toBe(429);
    expect(calls.length).toBe(2);
  });
});

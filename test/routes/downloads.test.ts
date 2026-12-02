import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepOrdersForPage } from "../../src/worker/services/orders";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, checkout, connectEvent, mailEnv, orderOf, pdf, shop, upload, type ProductBlock, type Shop, type Upload } from "../fixtures/store";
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
const mp3 = (name: string): Upload => ({ name, type: "audio/mpeg", bytes: new TextEncoder().encode("ID3 0123456789abcdefghij") });

/** A paid order for the product (bought now, as Stripe's webhook records it): its token, and the order's id. */
async function bought(s: Shop, p: ProductBlock) {
  const sessionId = await checkout(s, p);
  fake.paySession(sessionId, { email: "buyer@example.com", state: "WA" });
  const { env: e } = mailEnv();
  expect((await connectEvent(e, "checkout.session.completed", structuredClone(fake.checkoutSessions.get(sessionId)!), s.account)).status).toBe(200);
  const order = (await orderOf(sessionId))!;
  expect(order.status).toBe("paid");
  return { token: order.token, orderId: order.id };
}

function get(path: string, headers: Record<string, string> = {}) {
  return call(path, { headers: { "user-agent": "TestBrowser/1.0", ...headers } });
}
const logged = async (orderId: string) =>
  (await env.DB.prepare("SELECT file_key, at, ip, user_agent FROM downloads WHERE order_id = ? ORDER BY id").bind(orderId).all<{ file_key: string; at: number; ip: string; user_agent: string }>()).results;
const page = async (res: Response) => (await res.text()).replace(/&#39;/g, "'");
/** A file's bytes as text (res.text() warns on a body that isn't text). */
const body = async (res: Response) => new TextDecoder().decode(await res.arrayBuffer());

describe("download links", () => {
  it("stream a paid order's file as an attachment that's never cached, indexed or referred, and log each one", async () => {
    const s = await shop();
    const p = await addProduct(s, {}, [pdf("Sourdough guide (v2).pdf")]);
    const { token, orderId } = await bought(s, p);
    const file = p.files[0]!;
    const res = await get(`/d/${token}/${file.id}`, { "cf-connecting-ip": "203.0.113.41" });
    expect(res.status).toBe(200);
    expect(await body(res)).toBe("%PDF-1.7 Sourdough guide (v2).pdf");
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''Sourdough%20guide%20%28v2%29.pdf");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const [row, ...more] = await logged(orderId);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ ip: "203.0.113.41", user_agent: "TestBrowser/1.0" });
    expect(row!.file_key).toMatch(new RegExp(`^products/${s.pageId}/${p.id}/`));
    expect(Math.abs(row!.at - Date.now())).toBeLessThan(60_000);
  });

  it("answer 404 for an unknown order or file, and while the store is off", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const { token, orderId } = await bought(s, p);
    expect((await get(`/d/not-a-token/${p.files[0]!.id}`)).status).toBe(404);
    expect((await get(`/d/${token}/not-a-file`)).status).toBe(404);
    setStoreEnabledForTests(false);
    expect((await get(`/d/${token}/${p.files[0]!.id}`)).status).toBe(404);
    expect(await logged(orderId)).toEqual([]);
  });

  it("slow down someone guessing links from one address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await get(`/d/guess${i}/file`, { "cf-connecting-ip": "203.0.113.42" })).status);
    expect(statuses).toEqual([404, 404, 404, 404, 404, 429]);
  });

  it("stop with a plain page once the order is refunded, disputed or past its 12 months, and never log those", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const { token, orderId } = await bought(s, p);
    const path = `/d/${token}/${p.files[0]!.id}`;
    const set = (sql: string, ...binds: unknown[]) => env.DB.prepare(`UPDATE orders SET ${sql} WHERE id = ?`).bind(...binds, orderId).run();
    for (const [status, words] of [
      ["refunded", "This purchase was refunded, so its downloads have stopped."],
      ["lost", "This purchase was refunded, so its downloads have stopped."],
      ["disputed", "This purchase is under review, so its downloads are paused."],
    ] as const) {
      await set("status = ?", status);
      const res = await get(path);
      expect(res.status).toBe(410);
      expect(await page(res)).toContain(words);
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-robots-tag")).toBe("noindex");
    }
    await set("status = 'paid', keep_until = ?", Date.now() + DAY);
    expect((await get(path)).status).toBe(200);
    await set("keep_until = ?", Date.now() - 1000);
    const ended = await get(path);
    expect(ended.status).toBe(410);
    expect(await page(ended)).toContain("These downloads have ended.");
    expect(await logged(orderId)).toHaveLength(1);
  });

  it("stop for the rest of the UTC day after 30 downloads of one order, from anywhere", async () => {
    const s = await shop();
    const p = await addProduct(s, {}, [pdf("a.pdf"), pdf("b.pdf")]);
    const { token, orderId } = await bought(s, p);
    const other = await bought(s, p);
    for (let i = 0; i < 30; i++) {
      const res = await get(`/d/${token}/${p.files[i % 2]!.id}`, { "cf-connecting-ip": `198.51.100.${i}` });
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    const busy = await get(`/d/${token}/${p.files[0]!.id}`, { "cf-connecting-ip": "198.51.100.200" });
    expect(busy.status).toBe(429);
    expect(await page(busy)).toContain("This link has been used a lot today. It works again tomorrow.");
    expect(await logged(orderId)).toHaveLength(30);
    // Another buyer's link is its own.
    expect((await get(`/d/${other.token}/${p.files[0]!.id}`)).status).toBe(200);
    // The next UTC day it works again.
    await env.DB.prepare("UPDATE downloads SET at = at - ? WHERE order_id = ?").bind(DAY, orderId).run();
    expect((await get(`/d/${token}/${p.files[0]!.id}`)).status).toBe(200);
  });

  it("send parts of audio and video (206), counting only a request from the start", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread song" }, [mp3("song.mp3"), pdf("lyrics.pdf")]);
    const { token, orderId } = await bought(s, p);
    const song = `/d/${token}/${p.files[0]!.id}`;
    const whole = "ID3 0123456789abcdefghij";

    const first = await get(song, { range: "bytes=0-3" });
    expect(first.status).toBe(206);
    expect(await body(first)).toBe("ID3 ");
    expect(first.headers.get("content-range")).toBe(`bytes 0-3/${whole.length}`);
    expect(first.headers.get("content-length")).toBe("4");
    expect(first.headers.get("accept-ranges")).toBe("bytes");
    expect(first.headers.get("content-type")).toBe("audio/mpeg");
    expect(await logged(orderId)).toHaveLength(1);

    const rest = await get(song, { range: "bytes=4-" });
    expect(rest.status).toBe(206);
    expect(await body(rest)).toBe(whole.slice(4));
    expect(rest.headers.get("content-range")).toBe(`bytes 4-${whole.length - 1}/${whole.length}`);
    const tail = await get(song, { range: "bytes=-3" });
    expect(tail.status).toBe(206);
    expect(await body(tail)).toBe("hij");
    expect(await logged(orderId)).toHaveLength(1);

    const beyond = await get(song, { range: "bytes=999-" });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe(`bytes */${whole.length}`);
    await beyond.arrayBuffer();

    // Any other file comes whole, and counts.
    const lyrics = await get(`/d/${token}/${p.files[1]!.id}`, { range: "bytes=5-" });
    expect(lyrics.status).toBe(200);
    expect(await body(lyrics)).toBe("%PDF-1.7 lyrics.pdf");
    expect(await logged(orderId)).toHaveLength(2);

    // Once the day's 30 are used, parts stop too.
    const now = Date.now();
    await env.DB.batch(Array.from({ length: 28 }, () => env.DB.prepare("INSERT INTO downloads (order_id, file_key, at) VALUES (?, 'x', ?)").bind(orderId, now)));
    const stopped = await get(song, { range: "bytes=4-" });
    expect(stopped.status).toBe(429);
    await stopped.arrayBuffer();
  });

  it("don't count a HEAD request", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const { token, orderId } = await bought(s, p);
    const res = await call(`/d/${token}/${p.files[0]!.id}`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(await logged(orderId)).toEqual([]);
  });
});

describe("what a download link serves", () => {
  it("the newest version of the file, for buyers from before it changed too", async () => {
    const s = await shop();
    let p = await addProduct(s, {}, [pdf("guide.pdf")]);
    const early = await bought(s, p);
    const fileId = p.files[0]!.id;
    p = await upload(s, p.id, pdf("guide.pdf", " v2"), fileId);
    expect(p.files.map((f) => f.id)).toEqual([fileId]);
    const late = await bought(s, p);
    for (const buyer of [early, late]) {
      const res = await get(`/d/${buyer.token}/${fileId}`);
      expect(res.status).toBe(200);
      expect(await body(res)).toBe("%PDF-1.7 guide.pdf v2");
    }
    // The log says which version went out.
    const [earlyRow] = await logged(early.orderId);
    const [lateRow] = await logged(late.orderId);
    expect(earlyRow!.file_key).toBe(lateRow!.file_key);
  });

  it("a file the seller removed, to the people who bought it", async () => {
    const s = await shop();
    let p = await addProduct(s, {}, [pdf("guide.pdf"), pdf("bonus.pdf")]);
    const v1 = await bought(s, p);
    const bonus = p.files[1]!.id;
    p = await upload(s, p.id, pdf("bonus.pdf", " v2"), bonus);
    const v2 = await bought(s, p);
    expect((await call(`/api/page/blocks/${p.id}/files/${bonus}`, { method: "DELETE", cookie: s.cookie })).status).toBe(200);
    // Each buyer keeps the version they paid for.
    expect(await body(await get(`/d/${v1.token}/${bonus}`))).toBe("%PDF-1.7 bonus.pdf");
    expect(await body(await get(`/d/${v2.token}/${bonus}`))).toBe("%PDF-1.7 bonus.pdf v2");
  });

  it("keeps working after the seller deletes the product, and then the page (for 12 months)", async () => {
    const s = await shop();
    const p = await addProduct(s, {}, [pdf("guide.pdf")]);
    const { token } = await bought(s, p);
    const path = `/d/${token}/${p.files[0]!.id}`;
    expect((await call(`/api/page/blocks/${p.id}`, { method: "DELETE", cookie: s.cookie })).status).toBe(200);
    expect(await body(await get(path))).toBe("%PDF-1.7 guide.pdf");
    // What deleting a page will do: keep its orders for 12 months, then the page and its blocks go.
    const { env: e } = mailEnv();
    await keepOrdersForPage(e, s.pageId, ORIGIN);
    await env.DB.prepare("DELETE FROM pages WHERE id = ?").bind(s.pageId).run();
    expect(await env.DB.prepare("SELECT id FROM blocks WHERE id = ?").bind(p.id).first()).toBeNull();
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(await body(res)).toBe("%PDF-1.7 guide.pdf");
  });
});

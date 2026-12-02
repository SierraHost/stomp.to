import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { LISTING_REFUSED, setContentChecker, type Verdict } from "../../src/worker/services/guard";
import type { BlockView, PageView } from "../../src/worker/services/pages";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { CAPS, today } from "../../src/worker/services/usage";
import { call, signIn, uniqueHandle } from "../helpers";

/** The checker test/setup.ts installs (it has no listing check). */
const BASE_CHECKER = {
  text: async (_p: string, text: string): Promise<Verdict> => (text.includes("unsafe-test") ? "unsafe" : text.includes("unchecked-test") ? "unchecked" : "safe"),
  image: async (_p: string, _t: string, body: ArrayBuffer): Promise<Verdict> => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
};

beforeEach(() => setStoreEnabledForTests(true));
afterEach(() => {
  setStoreEnabledForTests(false);
  setContentChecker(BASE_CHECKER);
});

type ProductBlock = Extract<BlockView, { type: "product" }>;
const product = (page: PageView, id?: string) => page.blocks.find((b): b is ProductBlock => b.type === "product" && (!id || b.id === id));

async function owner() {
  const cookie = await signIn(`${uniqueHandle("own")}@example.com`);
  const handle = uniqueHandle("shop");
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as PageView;
  return { cookie, page, handle };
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

const addProduct = (cookie: string, body: Record<string, unknown> = {}) =>
  call("/api/page/blocks", { method: "POST", cookie, json: { type: "product", kind: "download", title: "Bread guide", priceCents: null, ...body } });
async function newProduct(cookie: string, body: Record<string, unknown> = {}) {
  const res = await addProduct(cookie, body);
  expect(res.status).toBe(200);
  return product((await res.json()) as PageView)!.id;
}

/** size: the Content-Length sent (null sends none). stream: send the body as a stream, as browsers do for big files. */
type Upload = { name?: string; type?: string; body?: string | Uint8Array<ArrayBuffer>; size?: number | null; replace?: string; stream?: boolean };
function upload(cookie: string, blockId: string, u: Upload = {}) {
  const bytes = typeof (u.body ?? "%PDF-1.7 bread") === "string" ? new TextEncoder().encode((u.body as string | undefined) ?? "%PDF-1.7 bread") : (u.body as Uint8Array<ArrayBuffer>);
  const headers: Record<string, string> = { "content-type": u.type ?? "application/pdf", "x-file-name": encodeURIComponent(u.name ?? "guide.pdf") };
  if (u.size !== null) headers["content-length"] = String(u.size ?? bytes.byteLength);
  // A body of known length gets a Content-Length when it has none; a stream lets the test send none.
  const streamed = u.stream || u.size === null;
  const body = streamed ? new ReadableStream({ start: (ctl) => (ctl.enqueue(bytes), ctl.close()) }) : bytes;
  return call(`/api/page/blocks/${blockId}/files${u.replace ? `?replace=${u.replace}` : ""}`, { method: "POST", cookie, headers, body, ...(streamed && { duplex: "half" }) } as RequestInit);
}
const removeFile = (cookie: string, blockId: string, fileId: string) => call(`/api/page/blocks/${blockId}/files/${fileId}`, { method: "DELETE", cookie });
const pageOf = async (cookie: string) => (await (await call("/api/page", { cookie })).json()) as PageView;
const keysIn = async (prefix: string) => (await env.FILES.list({ prefix })).objects.map((o) => o.key);
const seller = (pageId: string, canSell = true) =>
  env.DB.prepare("INSERT OR REPLACE INTO stripe_accounts (page_id, account_id, can_sell, details_submitted, updated_at) VALUES (?, ?, ?, 1, ?)").bind(pageId, `acct_${pageId}`, canSell ? 1 : 0, Date.now()).run();
async function order(pageId: string, blockId: string) {
  const id = newId();
  await env.DB.prepare(
    "INSERT INTO orders (id, page_id, block_id, stripe_account_id, product_json, buyer_email, amount_cents, checkout_session_id, token, created_at) VALUES (?, ?, ?, 'acct_1', '{}', 'b@example.com', 500, ?, ?, ?)",
  )
    .bind(id, pageId, blockId, `cs_${id}`, `tok_${id}`, Date.now())
    .run();
  return id;
}
const message = async (res: Response) => ((await res.json()) as { message: string }).message;

describe("product blocks through the API", () => {
  it("owners add and edit products; while selling is off, adding one says so plainly and products are hidden", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie, { description: "Step by step." });
    const edited = await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie: o.cookie, json: { priceCents: 900, compareAtCents: 1500, quantity: 20 } });
    expect(edited.status).toBe(200);
    expect(product((await edited.json()) as PageView, id)).toMatchObject({ price: "$9.00", compareAt: "$15.00", quantity: 20, slug: "bread-guide" });
    setStoreEnabledForTests(false);
    const refused = await addProduct(o.cookie);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_input", message: "Selling isn't available yet." });
    expect(product(await pageOf(o.cookie))).toBeUndefined();
    expect((await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie: o.cookie, json: { title: "x" } })).status).toBe(404);
  });

  it("editors can't add, remove or reprice products or touch their files; they change the words and placement", async () => {
    const o = await owner();
    const editor = await helper(o.cookie, "editor");
    const id = await newProduct(o.cookie);
    expect((await upload(o.cookie, id)).status).toBe(200);
    const fileId = product(await pageOf(o.cookie), id)!.files[0]!.id;

    expect((await addProduct(editor)).status).toBe(401);
    expect((await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie: editor, json: { priceCents: 100 } })).status).toBe(401);
    expect((await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie: editor, json: { kind: "service" } })).status).toBe(401);
    expect((await call(`/api/page/blocks/${id}`, { method: "DELETE", cookie: editor })).status).toBe(401);
    expect((await upload(editor, id, { name: "more.pdf" })).status).toBe(401);
    expect((await upload(editor, id, { replace: fileId })).status).toBe(401);
    expect((await removeFile(editor, id, fileId)).status).toBe(401);

    const words = await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie: editor, json: { title: "Bread, the guide", description: "New words", visible: false } });
    expect(words.status).toBe(200);
    expect((await call("/api/page/blocks/order", { method: "PUT", cookie: editor, json: { ids: [id] } })).status).toBe(200);
    expect(product(await pageOf(o.cookie), id)).toMatchObject({ title: "Bread, the guide", description: "New words", visible: false, priceCents: null, files: [{ id: fileId }] });

    // Admins do everything the owner does with products.
    const admin = await helper(o.cookie, "admin");
    expect((await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie: admin, json: { priceCents: 100 } })).status).toBe(200);
    expect((await upload(admin, id, { name: "more.pdf" })).status).toBe(400); // paid now, and no Stripe yet
    await seller(o.page.id);
    expect((await upload(admin, id, { name: "more.pdf" })).status).toBe(200);
    expect((await removeFile(admin, id, fileId)).status).toBe(200);
    expect((await addProduct(admin)).status).toBe(200);
    expect((await call(`/api/page/blocks/${id}`, { method: "DELETE", cookie: admin })).status).toBe(200);
  });

  it("editors don't see how many sold", async () => {
    const o = await owner();
    const editor = await helper(o.cookie, "editor");
    const id = await newProduct(o.cookie, { quantity: 1 });
    await order(o.page.id, id);
    expect(product(await pageOf(o.cookie), id)).toMatchObject({ sold: 1, soldOut: true });
    expect(product(await pageOf(editor), id)).toMatchObject({ sold: null, soldOut: true });
    const res = await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie: editor, json: { title: "Loaf" } });
    expect(product((await res.json()) as PageView, id)!.sold).toBeNull();
    // The editor opens with /api/me, which carries the page too.
    const me = async (cookie: string) => ((await (await call("/api/me", { cookie })).json()) as { page: PageView }).page;
    expect(product(await me(editor), id)!.sold).toBeNull();
    expect(product(await me(o.cookie), id)!.sold).toBe(1);
  });

  it("refuses a listing in Stripe's prohibited categories with a plain reason", async () => {
    setContentChecker({ ...BASE_CHECKER, listing: async (_p, t) => (t.includes("signals") ? "unsafe" : "safe") });
    const o = await owner();
    const res = await addProduct(o.cookie, { title: "Daily trading signals" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "content_blocked", message: LISTING_REFUSED });
    expect(product(await pageOf(o.cookie))).toBeUndefined();
  });

  it("shows a ready product on the page (buying.test.ts), and to AI agents in profile.json and llms.txt", async () => {
    const o = await owner();
    await call("/api/page/blocks", { method: "POST", cookie: o.cookie, json: { type: "link", title: "My blog", url: "https://blog.example.com/" } });
    const id = await newProduct(o.cookie, { title: "Secret sourdough" });
    expect((await upload(o.cookie, id)).status).toBe(200);
    expect(product(await pageOf(o.cookie), id)!.ready).toBe(true);
    const browser = { "user-agent": "Mozilla/5.0 (iPhone)" };
    expect(await (await call(`/${o.handle}`, { headers: browser })).text()).toContain("Secret sourdough");
    // test/mcp/storefront.test.ts has what machines see of a product.
    for (const path of [`/${o.handle}/profile.json`, `/${o.handle}/llms.txt`]) {
      const text = await (await call(path, { headers: browser })).text();
      expect(text).toContain("My blog");
      expect(text).toContain("Secret sourdough");
    }
  });
});

describe("product files", () => {
  it("streams the file into the private bucket and shows it without its key", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie);
    const res = await upload(o.cookie, id, { name: "../My Guide (v2).pdf", body: "%PDF-1.7 the whole loaf" });
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    expect(text).not.toContain("products/");
    const p = product((await res.json()) as PageView, id)!;
    expect(p.files).toEqual([{ id: expect.any(String), name: "My Guide (v2).pdf", size: 23, type: "application/pdf" }]);
    const [key] = await keysIn(`products/${o.page.id}/${id}/`);
    expect(key).toMatch(new RegExp(`^products/${o.page.id}/${id}/[A-Za-z0-9]+-My-Guide-v2\\.pdf$`));
    const stored = (await env.FILES.get(key!))!;
    expect(await stored.text()).toBe("%PDF-1.7 the whole loaf");
    expect(stored.httpMetadata?.contentType).toBe("application/pdf");
    expect((await env.MEDIA.list({ prefix: "products/" })).objects).toHaveLength(0);
    // Browsers stream big files: a streamed body with its Content-Length lands the same way.
    expect((await upload(o.cookie, id, { name: "streamed.pdf", body: "%PDF-1.7 streamed", stream: true })).status).toBe(200);
    expect(await keysIn(`products/${o.page.id}/${id}/`)).toHaveLength(2);
  });

  it("takes PDF, EPUB, images, audio, ZIP and video, checked by extension and type, and refuses programs by their first bytes", async () => {
    const o = await owner();
    await seller(o.page.id);
    const id = await newProduct(o.cookie, { priceCents: 500 });
    const ok: Upload[] = [
      { name: "book.epub", type: "application/epub+zip", body: "PK epub" },
      { name: "cover.JPG", type: "image/jpeg", body: "\xff\xd8 jpeg" },
      { name: "song.mp3", type: "audio/mpeg", body: "ID3 mp3" },
      { name: "pack.zip", type: "application/x-zip-compressed", body: "PK zip" },
      { name: "lesson.mp4", type: "video/mp4", body: "....ftyp" },
    ];
    for (const u of ok) expect((await upload(o.cookie, id, u)).status).toBe(200);
    const kinds = "Upload a PDF, ZIP, EPUB, image, audio or video file.";
    for (const u of [{ name: "setup.exe", type: "application/x-msdownload", body: "MZ" }, { name: "guide.pdf", type: "application/zip" }, { name: "page.html", type: "text/html" }, { name: "noext", type: "application/pdf" }]) {
      const res = await upload(o.cookie, id, u);
      expect(res.status).toBe(400);
      expect(await message(res)).toBe(kinds);
    }
    const programs = ["MZ\x90\x00", "\x7fELF", "\xcf\xfa\xed\xfe", "\xfe\xed\xfa\xce", "\xca\xfe\xba\xbe", "#!/bin/sh\nrm -rf /"];
    for (const head of programs) {
      const body = Uint8Array.from(head, (ch) => ch.charCodeAt(0));
      const res = await upload(o.cookie, id, { name: "guide.pdf", body });
      expect(res.status).toBe(400);
      expect(await message(res)).toBe("That file is a program, and programs can't be sold on stomp.to.");
    }
    expect(product(await pageOf(o.cookie), id)!.files).toHaveLength(ok.length);
    expect(await keysIn(`products/${o.page.id}/${id}/`)).toHaveLength(ok.length);
  });

  it("free products take PDF, images, audio and EPUB up to 25 MB without Stripe; ZIPs, videos and bigger files need a seller who can sell", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie);
    expect((await upload(o.cookie, id, { name: "song.wav", type: "audio/wav", body: "RIFF wav" })).status).toBe(200);
    const needsStripe = [
      { name: "pack.zip", type: "application/zip", body: "PK zip" },
      { name: "lesson.mov", type: "video/quicktime", body: "moov" },
      { name: "big.pdf", size: 25_000_001 },
    ];
    for (const u of needsStripe) {
      const res = await upload(o.cookie, id, u);
      expect(res.status).toBe(400);
      expect(await message(res)).toContain("Stripe");
    }
    // A Stripe account that can't take payments yet isn't enough.
    await seller(o.page.id, false);
    expect((await upload(o.cookie, id, needsStripe[0]!)).status).toBe(400);
    await seller(o.page.id, true);
    for (const u of needsStripe.slice(0, 2)) expect((await upload(o.cookie, id, u)).status).toBe(200);
    expect(await keysIn(`products/${o.page.id}/${id}/`)).toHaveLength(3);
  });

  it("paid products need a seller who can sell, and hold up to 10 files of up to 100 MB each", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie, { priceCents: 1500 });
    const res = await upload(o.cookie, id);
    expect(res.status).toBe(400);
    expect(await message(res)).toContain("Stripe");
    await seller(o.page.id);
    const tooBig = await upload(o.cookie, id, { size: 100_000_001 });
    expect(tooBig.status).toBe(413);
    expect(await message(tooBig)).toBe("Files can be at most 100 MB.");
    for (let i = 0; i < 10; i++) expect((await upload(o.cookie, id, { name: `part-${i}.pdf` })).status).toBe(200);
    const eleventh = await upload(o.cookie, id, { name: "part-10.pdf" });
    expect(eleventh.status).toBe(422);
    expect(await message(eleventh)).toBe("A product holds up to 10 files.");
    expect(await keysIn(`products/${o.page.id}/${id}/`)).toHaveLength(10);
  });

  it("a new version of a file replaces it for new buyers and keeps the old one for earlier buyers", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie);
    await upload(o.cookie, id, { body: "%PDF v1" });
    const first = product(await pageOf(o.cookie), id)!.files[0]!;
    const [oldKey] = await keysIn(`products/${o.page.id}/${id}/`);
    const res = await upload(o.cookie, id, { name: "guide-v2.pdf", body: "%PDF version 2", replace: first.id });
    expect(res.status).toBe(200);
    expect(product((await res.json()) as PageView, id)!.files).toEqual([{ id: first.id, name: "guide-v2.pdf", size: 14, type: "application/pdf" }]);
    const data = JSON.parse((await env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(id).first<{ data_json: string }>())!.data_json);
    expect(data.files).toHaveLength(1);
    expect(data.files[0].key).not.toBe(oldKey);
    expect(data.files[0].previousKeys).toEqual([oldKey]);
    expect(await (await env.FILES.get(data.files[0].key))!.text()).toBe("%PDF version 2");
    expect(await (await env.FILES.get(oldKey!))!.text()).toBe("%PDF v1");
    expect((await upload(o.cookie, id, { replace: "nope" })).status).toBe(404);
  });

  it("removing a file deletes its versions unless someone's order holds them", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie);
    await upload(o.cookie, id, { name: "a.pdf", body: "%PDF a1" });
    const a = product(await pageOf(o.cookie), id)!.files[0]!;
    const [a1] = await keysIn(`products/${o.page.id}/${id}/`);
    await upload(o.cookie, id, { name: "a.pdf", body: "%PDF a2", replace: a.id });
    await upload(o.cookie, id, { name: "b.pdf", body: "%PDF b" });
    const b = product(await pageOf(o.cookie), id)!.files[1]!;
    const bought = await order(o.page.id, id);
    await env.DB.prepare("INSERT INTO order_files (order_id, file_key, name, size) VALUES (?, ?, 'a.pdf', 7)").bind(bought, a1).run();

    const res = await removeFile(o.cookie, id, a.id);
    expect(res.status).toBe(200);
    expect(product((await res.json()) as PageView, id)!.files.map((f) => f.id)).toEqual([b.id]);
    const left = await keysIn(`products/${o.page.id}/${id}/`);
    expect(left).toContain(a1);
    expect(left).toHaveLength(2);
    expect((await removeFile(o.cookie, id, b.id)).status).toBe(200);
    expect(await keysIn(`products/${o.page.id}/${id}/`)).toEqual([a1]);
    expect((await removeFile(o.cookie, id, b.id)).status).toBe(404);
  });

  it("needs the file's name and size, and stores nothing when the upload is shorter than it said", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie);
    const noSize = await upload(o.cookie, id, { size: null });
    expect(noSize.status).toBe(400);
    expect(await message(noSize)).toBe("Send the file's size (Content-Length).");
    const noName = await call(`/api/page/blocks/${id}/files`, { method: "POST", cookie: o.cookie, headers: { "content-type": "application/pdf", "content-length": "4" }, body: "%PDF" });
    expect(noName.status).toBe(400);
    expect(await message(noName)).toBe("Send the file's name (x-file-name, URL-encoded).");
    const short = await upload(o.cookie, id, { body: "%PDF short", size: 5000 });
    expect(short.status).toBe(400);
    expect(await keysIn(`products/${o.page.id}/${id}/`)).toHaveLength(0);
    expect(product(await pageOf(o.cookie), id)!.files).toHaveLength(0);
  });

  it(`takes ${CAPS.productUploadsPerPage} uploads a page a day`, async () => {
    const o = await owner();
    const id = await newProduct(o.cookie);
    await env.DB.prepare("INSERT INTO usage_counters (key, day, count) VALUES (?, ?, ?)").bind(`product-files:${o.page.id}`, today(), CAPS.productUploadsPerPage).run();
    const res = await upload(o.cookie, id);
    expect(res.status).toBe(429);
    expect(await keysIn(`products/${o.page.id}/${id}/`)).toHaveLength(0);
  });

  it("answers 404 while selling is off, and tips take no files", async () => {
    const o = await owner();
    const id = await newProduct(o.cookie);
    const tip = await newProduct(o.cookie, { kind: "tip", title: "Tip jar", priceCents: undefined, pwyw: { minCents: 100 } });
    const tipRes = await upload(o.cookie, tip);
    expect(tipRes.status).toBe(400);
    expect(await message(tipRes)).toBe("Tips don't have files.");
    setStoreEnabledForTests(false);
    expect((await upload(o.cookie, id)).status).toBe(404);
    expect((await removeFile(o.cookie, id, "x")).status).toBe(404);
  });
});

describe("what removing a product would do", () => {
  const removal = (cookie: string, id: string) => call(`/api/page/blocks/${id}/removal`, { cookie });
  const orderFor = (pageId: string, blockId: string, status: string) =>
    env.DB.prepare(
      "INSERT INTO orders (id, page_id, block_id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, ?, ?, 'acct_1', '{}', 'b@example.com', 500, ?, ?, ?, ?)",
    )
      .bind(...((id) => [id, pageId, blockId, status, `cs_${id}`, `tok_${id}`, Date.now()])(newId()))
      .run();

  it("tells the editor whether it'd be deleted, or kept for its buyers or an unpaid checkout, whatever the sold count says", async () => {
    const o = await owner();
    const none = await newProduct(o.cookie, { title: "Nobody bought" });
    expect(await (await removal(o.cookie, none)).json()).toEqual({ keptFor: null });
    // Refunded only: nothing counts as sold, but the buyer's order is kept.
    const refunded = await newProduct(o.cookie, { title: "Refunded" });
    await orderFor(o.page.id, refunded, "refunded");
    expect(await (await removal(o.cookie, refunded)).json()).toEqual({ keptFor: "buyers" });
    // An unpaid checkout: it counts as one sold while Stripe's page is open, but nobody has bought it.
    const open = await newProduct(o.cookie, { title: "Open checkout" });
    await orderFor(o.page.id, open, "open");
    const page = await pageOf(o.cookie);
    expect(product(page, open)).toMatchObject({ sold: 1 });
    expect(product(page, refunded)).toMatchObject({ sold: 0 });
    expect(await (await removal(o.cookie, open)).json()).toEqual({ keptFor: "checkout" });
    // Only the owner and admins remove products.
    const editor = await helper(o.cookie, "editor");
    expect((await removal(editor, open)).status).toBe(401);
    expect((await removal(o.cookie, "nope")).status).toBe(404);
  });
});

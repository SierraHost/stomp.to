/**
 * A page that sells, for the store's tests after checkout (webhooks, delivery, downloads): a signed-in owner with a
 * connected Stripe account, products with files, and checkouts made from the buy sheet as a buyer would.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { expect } from "vitest";
import { createApp } from "../../src/worker/app";
import type { Env } from "../../src/worker/env";
import type { BlockView, PageView } from "../../src/worker/services/pages";
import { call, ORIGIN, signIn, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";
import { type Buyer, type FakeStripe, signPayload, stripeEvent, webhookSecret } from "./stripe";

export type ProductBlock = Extract<BlockView, { type: "product" }>;

/** An order as the database has it (snake_case). */
export type OrderRow = {
  id: string;
  page_id: string | null;
  block_id: string | null;
  stripe_account_id: string;
  product_json: string;
  buyer_email: string;
  amount_cents: number;
  fee_cents: number;
  status: string;
  checkout_session_id: string;
  payment_intent_id: string | null;
  charge_id: string | null;
  shipping_json: string | null;
  token: string;
  shipped_at: number | null;
  delivered_at: number | null;
  created_at: number;
  keep_until: number | null;
};

/** A page that can sell: signed in, named "Rae Bakes", with a connected Stripe account that can take payments (unless `seller` is false). */
export async function shop({ displayName = "Rae Bakes", seller = true } = {}) {
  const email = `${uniqueHandle("own")}@example.com`;
  const cookie = await signIn(email);
  const handle = uniqueHandle("bake");
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as PageView;
  expect((await call("/api/page/profile", { method: "PATCH", cookie, json: { displayName } })).status).toBe(200);
  const account = `acct_${page.id}`;
  if (seller) await env.DB.prepare("INSERT INTO stripe_accounts (page_id, account_id, can_sell, details_submitted, updated_at) VALUES (?, ?, 1, 1, ?)").bind(page.id, account, Date.now()).run();
  return { cookie, email, handle, pageId: page.id, account };
}
export type Shop = Awaited<ReturnType<typeof shop>>;

export type Upload = { name: string; type: string; bytes: Uint8Array<ArrayBuffer> };
/** A small PDF named `name`, whose bytes say which file (and version) it is. */
export const pdf = (name: string, version = ""): Upload => ({ name, type: "application/pdf", bytes: new TextEncoder().encode(`%PDF-1.7 ${name}${version}`) });

const productIn = (page: PageView, id: string) => page.blocks.find((b): b is ProductBlock => b.type === "product" && b.id === id)!;

/** Uploads a file to a product (`replace`: a file's id, for a new version of it) and returns the product. */
export async function upload(s: Shop, productId: string, file: Upload, replace?: string): Promise<ProductBlock> {
  const query = replace ? `?replace=${encodeURIComponent(replace)}` : "";
  const res = await call(`/api/page/blocks/${productId}/files${query}`, {
    method: "POST",
    cookie: s.cookie,
    headers: { "content-type": file.type, "x-file-name": file.name, "content-length": String(file.bytes.byteLength) },
    body: file.bytes,
  });
  expect(res.status).toBe(200);
  return productIn((await res.json()) as PageView, productId);
}

/** Adds a product (a $12 download by default) with its files. */
export async function addProduct(s: Shop, body: Record<string, unknown> = {}, files: Upload[] = [pdf("guide.pdf")]): Promise<ProductBlock> {
  const title = (body.title as string | undefined) ?? `Bread guide ${uniqueHandle("")}`;
  const res = await call("/api/page/blocks", { method: "POST", cookie: s.cookie, json: { type: "product", kind: "download", description: "Forty loaves, step by step.", priceCents: 1200, ...body, title } });
  expect(res.status).toBe(200);
  let p = ((await res.json()) as PageView).blocks.find((b): b is ProductBlock => b.type === "product" && b.title === title)!;
  for (const f of files) p = await upload(s, p.id, f);
  return p;
}

/** Posts the product's buy sheet from the US. */
export function buyFrom(s: Shop, p: ProductBlock, fields: Record<string, string> = { policy: "1" }) {
  return call(`/${s.handle}/p/${p.slug}/buy`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(), cf: { country: "US" } } as RequestInit);
}

/** Buys a paid product from the sheet and returns its Checkout Session's id (the order stays open until Stripe says it's paid). */
export async function checkout(s: Shop, p: ProductBlock, fields: Record<string, string> = { policy: "1" }): Promise<string> {
  const res = await buyFrom(s, p, fields);
  expect(res.status).toBe(303);
  return new URL(res.headers.get("location")!).pathname.split("/").pop()!;
}

export const orderOf = (sessionId: string) => env.DB.prepare("SELECT * FROM orders WHERE checkout_session_id = ?").bind(sessionId).first<OrderRow>();
export const orderById = (id: string) => env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(id).first<OrderRow>();
export const fileIdsOf = async (orderId: string) =>
  (await env.DB.prepare("SELECT file_id FROM order_files WHERE order_id = ? ORDER BY rowid").bind(orderId).all<{ file_id: string }>()).results.map((r) => r.file_id);

/** A test env that sends email to a fake mailer (DEV_MODE off), and what it sent. */
export function mailEnv(extra: Partial<Env> = {}) {
  const { sent, mailer } = fakeMailer();
  return { env: liveEnv(mailer, extra), sent };
}

/** A request to the app with a test env of its own (one that sends email, say); waits for its waitUntil work. */
export async function callWith(e: Env, path: string, init: RequestInit & { cookie?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  const ctx = createExecutionContext();
  const res = await createApp().fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" }), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/**
 * A paid order for the product, as a buyer makes it: bought from the sheet, paid on the fake, and recorded by Stripe's
 * webhook (with `env`, so its delivery email goes to that env's mailer). Returns the order and its charge.
 */
export async function paidOrder(
  fake: FakeStripe,
  s: Shop,
  p: ProductBlock,
  o: { buyer?: Buyer; fields?: Record<string, string>; env?: Env } = {},
): Promise<{ order: OrderRow; chargeId: string }> {
  const sessionId = await checkout(s, p, o.fields);
  const { charge } = fake.paySession(sessionId, { email: "buyer@example.com", state: "OR", ...o.buyer });
  const res = await connectEvent(o.env ?? mailEnv().env, "checkout.session.completed", structuredClone(fake.checkoutSessions.get(sessionId)!), s.account);
  expect(res.status).toBe(200);
  const order = (await orderOf(sessionId))!;
  expect(order.status).toBe("paid");
  return { order, chargeId: charge.id };
}

/** Posts a signed Connect event (from the seller's `account`) to /stripe/connect, with the given env. */
export async function connectEvent(e: Env, type: string, object: Record<string, unknown>, account: string): Promise<Response> {
  const body = JSON.stringify(stripeEvent(type, object, { account }));
  const signature = await signPayload(body, webhookSecret("connect"));
  return callWith(e, "/stripe/connect", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signature }, body });
}

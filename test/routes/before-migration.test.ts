import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import * as svc from "../../src/worker/services/pages";
import { postWebhook, stripeEvent } from "../fixtures/stripe";
import { call, db, signIn, uniqueHandle } from "../helpers";

/**
 * A deployment can run new code before its migrations are applied (0003 here). Without the page_settings table every
 * page still works, settings read as defaults (not ready), and changing one says it's almost ready.
 */
describe("before the page settings migration", () => {
  it("keeps pages, the editor API and the sitemap working without the page_settings table", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("nomig");
    expect((await call("/api/page", { method: "POST", cookie, json: { handle } })).status).toBe(200);
    const page = (await svc.getPageByHandle(db(), handle))!;
    await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
    await env.DB.exec("DROP TABLE page_settings");
    try {
      const html = await call(`/${handle}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } });
      expect(html.status).toBe(200);
      expect(await html.text()).toContain("shop.example.com");
      const me = (await (await call("/api/page", { cookie })).json()) as { settings: { ready: boolean } };
      expect(me.settings.ready).toBe(false);
      const change = await call("/api/page/settings", { method: "PATCH", cookie, json: { utm: null } });
      expect(change.status).toBe(503);
      expect((await call("/pages_sitemap.xml")).status).toBe(200);
      expect((await call(`/${handle}/profile.json`)).status).toBe(200);
    } finally {
      await env.DB.exec("CREATE TABLE IF NOT EXISTS `page_settings` (`page_id` text PRIMARY KEY NOT NULL, `settings_json` text DEFAULT '{}' NOT NULL, `updated_at` integer NOT NULL, FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade)");
    }
  });
});

/**
 * Migrations 0004–0006 (phones, connections, people) also ship before they're applied. Without their
 * tables, signing in, editing, subscribing and confirming all keep working.
 */
describe("before migrations 0004-0006", () => {
  it("keeps the editor, sign-ups and the AI-facing lists working without the new tables", async () => {
    const tables = ["subscriber_phones", "connection_jobs", "connections", "page_members", "page_invites", "page_activity"];
    const cookie = await signIn();
    const handle = uniqueHandle("old");
    expect((await call("/api/page", { method: "POST", cookie, json: { handle } })).status).toBe(200);
    for (const t of tables) await env.DB.exec(`DROP TABLE ${t}`);
    try {
      const me = (await (await call("/api/me", { cookie })).json()) as { role: string; pages: unknown[] };
      expect(me).toMatchObject({ role: "owner" });
      expect(me.pages).toHaveLength(1);
      expect((await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "Still works" } })).status).toBe(200);
      expect((await call("/api/page/visitors", { method: "PUT", cookie, json: { allowSubscribe: true } })).status).toBe(200);
      expect(((await (await call("/api/page/people", { cookie })).json()) as { people: unknown[] }).people).toHaveLength(1);
      expect(((await (await call("/api/page/connections", { cookie })).json()) as { ready: boolean }).ready).toBe(false);
      expect((await call("/api/page/subscribers.csv", { cookie })).status).toBe(200);
      const sub = await call(`/${handle}/subscribe`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: "fan@example.com" }).toString() });
      expect(sub.status).toBe(200);
      expect((await call(`/${handle}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } })).status).toBe(200);
    } finally {
      const pending = env.TEST_MIGRATIONS.filter((m) => /^000[4-6]_/.test(m.name));
      for (const m of pending) for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });
});

/** Migration 0007 (release reminders) ships before it's applied: releases still count down and the hourly job still runs. */
describe("before migration 0007", () => {
  it("shows upcoming releases and says reminders are almost ready", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("rel");
    expect((await call("/api/page", { method: "POST", cookie, json: { handle } })).status).toBe(200);
    const releaseAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const added = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "music", title: "Soon", artist: "Maya", releaseAt } });
    expect(added.status).toBe(200);
    const blockId = ((await added.json()) as { blocks: { id: string }[] }).blocks[0]!.id;
    await env.DB.exec("DROP TABLE release_reminders");
    try {
      expect(await (await call("/api/page/reminders", { cookie })).json()).toEqual({ ready: false, counts: {} });
      const browser = { "user-agent": "Mozilla/5.0 (iPhone)", "sec-fetch-site": "same-origin" };
      expect(await (await call(`/${handle}`, { headers: browser })).text()).toContain("Remind me");
      const res = await call(`/${handle}/remind`, {
        method: "POST",
        headers: { ...browser, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ block: blockId, email: "fan@example.com" }).toString(),
      });
      // Visitor forms answer every problem with a 400 page and the message.
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("almost ready");
      const { runDueReleases } = await import("../../src/worker/services/releases");
      await expect(runDueReleases(env, "https://stomp.test", Date.now() + 4 * 86_400_000)).resolves.toMatchObject({ sent: 0 });
    } finally {
      await env.DB.exec(
        "CREATE TABLE IF NOT EXISTS `release_reminders` (`block_id` text NOT NULL, `page_id` text NOT NULL, `email` text NOT NULL, `via` text NOT NULL, `created_at` integer NOT NULL, PRIMARY KEY(`block_id`, `email`), FOREIGN KEY (`block_id`) REFERENCES `blocks`(`id`) ON UPDATE no action ON DELETE cascade, FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade)",
      );
      await env.DB.exec("CREATE INDEX IF NOT EXISTS `release_reminders_page_idx` ON `release_reminders` (`page_id`)");
    }
  });
});

/** Migration 0008 (the store) ships before it's applied: pages keep working and the store says it's almost ready. */
/** What selling costs on the test deployment (vitest.config.ts). */
const PRICING = { feePercent: 4, pro: { monthlyUsd: 15 } };

describe("before migration 0008", () => {
  afterEach(() => setStoreEnabledForTests(false));
  const TABLES = ["downloads", "order_files", "orders", "stripe_accounts", "discount_codes", "pro_plans", "purchase_codes", "purchase_sessions", "state_totals", "store_settings"];
  const SETTINGS = { refundPolicy: "final", refundText: "", chargeTax: false, policyText: "All sales final." };
  const NO_PRO = { active: false, status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false };

  it("creates every store table, and a paid order outlives its product and its page", async () => {
    const rows = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results.map((r) => r.name);
    for (const t of TABLES) expect(rows).toContain(t);
    const cookie = await signIn();
    expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("keep") } })).status).toBe(200);
    const blockRes = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "Product" } });
    const blockId = ((await blockRes.json()) as { blocks: { id: string }[] }).blocks[0]!.id;
    const pageId = (await env.DB.prepare("SELECT page_id AS id FROM blocks WHERE id = ?").bind(blockId).first<{ id: string }>())!.id;
    const orderId = `ord_${blockId}`;
    await env.DB.prepare(
      "INSERT INTO orders (id, page_id, block_id, stripe_account_id, product_json, buyer_email, amount_cents, checkout_session_id, token, created_at) VALUES (?, ?, ?, 'acct_1', '{}', 'b@example.com', 500, ?, ?, 1)",
    ).bind(orderId, pageId, blockId, `cs_${blockId}`, `tok_${blockId}`).run();
    await env.DB.prepare("INSERT INTO order_files (order_id, file_key, name, size) VALUES (?, 'k', 'a.pdf', 1)").bind(orderId).run();
    await env.DB.prepare("INSERT INTO downloads (order_id, file_key, at) VALUES (?, 'k', 1)").bind(orderId).run();
    await env.DB.prepare("DELETE FROM blocks WHERE id = ?").bind(blockId).run();
    await env.DB.prepare("DELETE FROM pages WHERE id = ?").bind(pageId).run();
    const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE order_id = ?`).bind(orderId).first<{ n: number }>())!.n;
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE id = ?").bind(orderId).first<{ n: number }>())!.n).toBe(1);
    expect(await count("order_files")).toBe(1);
    expect(await count("downloads")).toBe(1);
  });

  it("answers 404 while the store is off, and ready true once the tables exist", async () => {
    const cookie = await signIn();
    expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("st") } })).status).toBe(200);
    expect((await call("/api/page/store", { cookie })).status).toBe(404);
    setStoreEnabledForTests(true);
    expect(await (await call("/api/page/store", { cookie })).json()).toEqual({ ready: true, connected: false, canSell: false, detailsSubmitted: false, settings: SETTINGS, pro: NO_PRO, taxProblem: null, pricing: PRICING });
  });

  it("keeps pages working and says the store is almost ready without the tables", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("nostore");
    expect((await call("/api/page", { method: "POST", cookie, json: { handle } })).status).toBe(200);
    await env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join(";"));
    try {
      setStoreEnabledForTests(true);
      expect(await (await call("/api/page/store", { cookie })).json()).toEqual({ ready: false, connected: false, canSell: false, detailsSubmitted: false, settings: SETTINGS, pro: NO_PRO, taxProblem: null, pricing: PRICING });
      const settings = await call("/api/page/store/settings", { method: "PATCH", cookie, json: { refundPolicy: "14days" } });
      expect(settings.status).toBe(503);
      expect((await call("/api/page/store/discounts", { method: "POST", cookie, json: { code: "SOON", percent: 10 } })).status).toBe(503);
      const connect = await call("/api/page/store/connect", { method: "POST", cookie });
      expect(connect.status).toBe(503);
      expect(((await connect.json()) as { message: string }).message).toBe("Selling is almost ready. Try again in a little while.");
      // Pro too: nothing to buy or manage yet, and Stripe's Pro events wait (503, so Stripe sends them again later).
      expect((await call("/api/page/store/pro/checkout", { method: "POST", cookie })).status).toBe(503);
      expect((await call("/api/page/store/pro/portal", { method: "POST", cookie })).status).toBe(503);
      // Pro's event waits for the tables (Stripe sends it again); another product's has nothing to wait for.
      const event = stripeEvent("customer.subscription.updated", { id: "sub_test_early", object: "subscription", metadata: { page_id: "page_early" } });
      expect((await postWebhook("platform", event)).status).toBe(503);
      const foreign = stripeEvent("customer.subscription.updated", { id: "sub_test_other", object: "subscription", metadata: {} });
      expect((await postWebhook("platform", foreign)).status).toBe(200);
      expect((await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "Still works" } })).status).toBe(200);
      expect((await call(`/${handle}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } })).status).toBe(200);
      // Sales, the purchases library and the store's jobs wait for the tables too.
      expect((await call("/api/page/store/orders", { cookie })).status).toBe(503);
      const library = await call("/purchases");
      expect(library.status).toBe(503);
      expect(await library.text()).toContain("almost ready");
      const { deliverMissed } = await import("../../src/worker/services/orders");
      const { runTaxWatch } = await import("../../src/worker/services/taxWatch");
      const { cleanupPurchases } = await import("../../src/worker/services/purchases");
      await expect(deliverMissed(env, "https://stomp.test")).resolves.toMatchObject({ sent: 0 });
      await expect(runTaxWatch(env, Date.now())).resolves.toMatchObject({ sent: false });
      await expect(cleanupPurchases(env)).resolves.toBeDefined();
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => /^0008_/.test(x.name))!;
      for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });

  it("adds, shows and removes products without the tables: nothing sold, no Stripe, no orders holding files", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("noorders");
    const pageId = ((await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as { id: string }).id;
    const send = (blockId: string, name: string, type: string, text: string, query = "") => {
      const body = new TextEncoder().encode(text);
      return call(`/api/page/blocks/${blockId}/files${query}`, { method: "POST", cookie, headers: { "content-type": type, "x-file-name": name, "content-length": String(body.byteLength) }, body });
    };
    const stored = async () => (await env.FILES.list({ prefix: `products/${pageId}/` })).objects.length;
    await env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join(";"));
    try {
      setStoreEnabledForTests(true);
      const added = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "product", kind: "download", title: "Zine", priceCents: null } });
      expect(added.status).toBe(200);
      const id = ((await added.json()) as { blocks: { id: string }[] }).blocks[0]!.id;
      expect((await send(id, "zine.pdf", "application/pdf", "%PDF zine")).status).toBe(200);
      expect((await send(id, "extra.pdf", "application/pdf", "%PDF extra")).status).toBe(200);
      // ZIPs need a Stripe account, and there can't be one yet.
      expect((await send(id, "pack.zip", "application/zip", "PK zip")).status).toBe(400);
      const me = (await (await call("/api/page", { cookie })).json()) as { blocks: { id: string; sold: number; ready: boolean; files: { id: string }[] }[] };
      expect(me.blocks[0]).toMatchObject({ sold: 0, ready: true });
      expect(await stored()).toBe(2);
      expect((await call(`/api/page/blocks/${id}/files/${me.blocks[0]!.files[1]!.id}`, { method: "DELETE", cookie })).status).toBe(200);
      expect(await stored()).toBe(1);
      expect((await call(`/${handle}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } })).status).toBe(200);
      expect((await call(`/api/page/blocks/${id}`, { method: "DELETE", cookie })).status).toBe(200);
      expect(await stored()).toBe(0);
      expect(await env.DB.prepare("SELECT id FROM blocks WHERE id = ?").bind(id).first()).toBeNull();
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => /^0008_/.test(x.name))!;
      for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });

  it("shows a free product's page without the tables, and says buying is almost ready", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("nobuy");
    expect((await call("/api/page", { method: "POST", cookie, json: { handle } })).status).toBe(200);
    await env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join(";"));
    try {
      setStoreEnabledForTests(true);
      const added = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "product", kind: "download", title: "Zine", priceCents: null } });
      const product = ((await added.json()) as { blocks: { id: string; slug: string }[] }).blocks[0]!;
      const body = new TextEncoder().encode("%PDF zine");
      await call(`/api/page/blocks/${product.id}/files`, { method: "POST", cookie, headers: { "content-type": "application/pdf", "x-file-name": "zine.pdf", "content-length": String(body.byteLength) }, body });
      const browser = { "user-agent": "Mozilla/5.0 (iPhone)" };
      const page = await call(`/${handle}/p/${product.slug}`, { headers: browser });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("All sales final.");
      expect(await (await call(`/${handle}`, { headers: browser })).text()).toContain(`/${handle}/p/${product.slug}`);
      const res = await call(`/${handle}/p/${product.slug}/buy`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=fan%40example.com" });
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("Selling is almost ready. Try again in a little while.");
      expect((await call(`/${handle}/thanks?session=cs_test_1`, { headers: browser })).status).toBe(404);
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => /^0008_/.test(x.name))!;
      for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });
});

/**
 * Migration 0009 (several pages per account) ships before it's applied: pages.user_id is still unique then. A first
 * page is made as always; a second one, or a handover to someone who already owns a page, says it's almost ready.
 */
describe("before migration 0009", () => {
  it("makes first pages, and says more pages per account are almost ready", async () => {
    const pageCookie = (res: Response) => (res.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0];
    const email = `${uniqueHandle("one")}@example.com`;
    const cookie = await signIn(email);
    const first = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("one") } });
    expect(first.status).toBe(200);
    const owner = `${cookie}; ${pageCookie(first)}`;
    const otherEmail = `${uniqueHandle("two")}@example.com`;
    const other = await signIn(otherEmail);
    expect((await call("/api/page", { method: "POST", cookie: other, json: { handle: uniqueHandle("two") } })).status).toBe(200);
    // The unique index 0009 drops, kept to these two people so other tests' pages can't clash with it.
    const ids = (await env.DB.prepare("SELECT id FROM users WHERE email IN (?, ?)").bind(email, otherEmail).all<{ id: string }>()).results.map((r) => r.id);
    expect(ids).toHaveLength(2);
    await env.DB.exec(`CREATE UNIQUE INDEX pages_user_id_unique ON pages (user_id) WHERE user_id IN ('${ids.join("', '")}')`);
    try {
      const second = await call("/api/page", { method: "POST", cookie: owner, json: { handle: uniqueHandle("two") } });
      expect(second.status).toBe(503);
      expect(((await second.json()) as { message: string }).message).toBe("More pages per account is almost ready. Try again in a little while.");
      // Handing a page to someone who already owns one waits too, and changes nothing.
      const offered = await call("/api/page/handover", { method: "POST", cookie: owner, json: { email: otherEmail } });
      expect(offered.status).toBe(200);
      const token = new URL(((await offered.json()) as { devLink: string }).devLink).searchParams.get("t")!;
      const accepted = await call("/invite", { method: "POST", cookie: other, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
      expect(accepted.status).toBe(503);
      expect(await accepted.text()).toContain("almost ready");
      expect(((await (await call("/api/me", { cookie: owner })).json()) as { role: string }).role).toBe("owner");
      expect((await call("/api/page/blocks", { method: "POST", cookie: owner, json: { type: "header", text: "Still works" } })).status).toBe(200);
    } finally {
      await env.DB.exec("DROP INDEX pages_user_id_unique");
    }
  });
});

/** Handing a page over checks its payouts and Pro, which don't exist before migration 0008: nothing blocks it then. */
describe("handing a page over before migration 0008", () => {
  const TABLES = ["downloads", "order_files", "orders", "stripe_accounts", "discount_codes", "pro_plans", "purchase_codes", "purchase_sessions", "state_totals", "store_settings"];

  it("works without the store's tables", async () => {
    const pageCookie = (res: Response) => (res.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0];
    const cookie = await signIn();
    const created = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("hand") } });
    const owner = `${cookie}; ${pageCookie(created)}`;
    const email = `${uniqueHandle("new")}@example.com`;
    const recipient = await signIn(email);
    await env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join(";"));
    try {
      const offered = await call("/api/page/handover", { method: "POST", cookie: owner, json: { email } });
      expect(offered.status).toBe(200);
      const token = new URL(((await offered.json()) as { devLink: string }).devLink).searchParams.get("t")!;
      const accepted = await call("/invite", { method: "POST", cookie: recipient, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
      expect(accepted.status).toBe(302);
      expect(((await (await call("/api/me", { cookie: `${recipient}; ${pageCookie(accepted)}` })).json()) as { role: string }).role).toBe("owner");
      expect(((await (await call("/api/me", { cookie: owner })).json()) as { role: string }).role).toBe("admin");
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => /^0008_/.test(x.name))!;
      for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });
});

/**
 * Migration 0010 (sign-in codes, passkeys, Google accounts) ships before it's applied. Without its tables, signing in by
 * link (and with Google, by email) keeps working, the email has no code, and passkeys say they're almost ready.
 */
describe("before migration 0010", () => {
  // Children first, so the foreign keys don't get in the way.
  const TABLES = ["passkey_sessions", "passkey_challenges", "passkeys", "login_codes", "user_identities", "page_security"];
  const restore = async () => {
    const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `passkeys`")))!;
    for (const q of m.queries) await env.DB.prepare(q).run();
  };

  it("keeps sign-in, the editor and AI apps working, and says passkeys are almost ready", async () => {
    const { MCP_PASSKEY_REQUIRED, buildOwnerMcpServer } = await import("../../src/worker/mcp/owner");
    const { cleanupExpired } = await import("../../src/worker/auth/cleanup");
    const { fakeGoogle } = await import("../fixtures/google");
    const { setGoogleFetcher } = await import("../../src/worker/auth/google");
    const { softPasskey } = await import("../fixtures/passkey");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const email = `nomig${crypto.randomUUID().slice(0, 8)}@gmail.com`;
    const earlier = await signIn(email);
    const handle = uniqueHandle("nopk");
    expect((await call("/api/page", { method: "POST", cookie: earlier, json: { handle } })).status).toBe(200);
    await env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join(";"));
    try {
      // The email has the link only, and the code box doesn't show.
      const requested = (await (await call("/api/auth/request", { method: "POST", json: { email } })).json()) as { code: boolean; devLink?: string; devCode?: string };
      expect(requested.code).toBe(false);
      expect(requested.devCode).toBeUndefined();
      expect((await call("/api/auth/code", { method: "POST", json: { email, code: "123456" } })).status).toBe(400);
      const cookie = await signIn(email);
      expect(cookie).toMatch(/^stomp_session=/);
      const me = (await (await call("/api/me", { cookie })).json()) as { page: { handle: string }; locked: unknown; signin: { passkey: boolean }; passkeys: { ready: boolean; count: number } };
      expect(me).toMatchObject({ page: { handle }, locked: null, signin: { passkey: false }, passkeys: { ready: false, count: 0 } });
      expect(((await (await call("/api/config")).json()) as { passkeys: boolean }).passkeys).toBe(false);
      expect((await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "Still works" } })).status).toBe(200);

      // Passkeys: almost ready, never a 500.
      expect(await (await call("/api/account/passkeys", { cookie })).json()).toEqual({ ready: false, passkeys: [], passkeySession: false, locked: false });
      const add = await call("/api/account/passkeys/options", { method: "POST", cookie });
      expect(add.status).toBe(503);
      expect(((await add.json()) as { message: string }).message).toBe("Passkeys are almost ready. Try again in a little while.");
      expect((await call("/api/auth/passkey/options", { method: "POST" })).status).toBe(503);
      const pk = await softPasskey();
      const fake = { challengeId: "x", response: await pk.assert({ challenge: "abc" }, "https://stomp.test") };
      expect((await call("/api/auth/passkey", { method: "POST", json: fake })).status).toBe(503);
      expect((await call("/api/page/settings/passkeys", { method: "PUT", cookie, json: { on: true } })).status).toBe(503);
      expect(await (await call("/api/page/settings/passkeys", { cookie })).json()).toMatchObject({ ready: false, on: false });
      expect(((await (await call("/api/me", { cookie })).json()) as { requirePasskey: boolean }).requirePasskey).toBe(false);

      // Google finds the person by email.
      const google = await fakeGoogle({ sub: "1234567890", email });
      const start = await call("/auth/google");
      google.start(start.headers.get("location")!);
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const back = await call(`/auth/google/callback?code=${google.code}&state=${state}`, { cookie: start.headers.get("set-cookie")!.split(";")[0] });
      setGoogleFetcher(async () => new Response("no network in tests", { status: 503 }));
      expect(back.headers.get("location")).toBe("/edit");
      const googleSession = back.headers.getSetCookie().find((c) => c.startsWith("stomp_session="))!.split(";")[0]!;
      expect(((await (await call("/api/me", { cookie: googleSession })).json()) as { page: { handle: string } }).page.handle).toBe(handle);

      // AI apps and the daily cleanup.
      const userId = ((await (await call("/api/me", { cookie })).json()) as { user: { id: string } }).user.id;
      const [a, b] = InMemoryTransport.createLinkedPair();
      await buildOwnerMcpServer(env, userId, "https://stomp.test").connect(a);
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(b);
      const page = await client.callTool({ name: "get_my_page", arguments: {} });
      expect(page.isError).toBeFalsy();
      expect(JSON.stringify(page)).not.toContain(MCP_PASSKEY_REQUIRED);
      await expect(cleanupExpired(db())).resolves.toBeUndefined();
      expect((await call("/api/auth/logout", { method: "POST", cookie })).status).toBe(200);
    } finally {
      await restore();
    }
  });
});

/**
 * The API keys migration (api_keys, api_key_pages, api_idempotency) ships before it's applied: Settings → API says keys
 * are almost ready, and the editor keeps working. Found by what it creates, so its number can change.
 */
describe("before the API keys migration", () => {
  const TABLES = ["api_key_pages", "api_keys", "api_idempotency", "webhook_endpoint_apps", "revoked_grants"];
  const restore = async () => {
    const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `api_keys`")))!;
    for (const q of m.queries) await env.DB.prepare(q).run();
  };

  it("says API keys are almost ready and keeps the editor working", async () => {
    const cookie = await signIn();
    expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("nokey") } })).status).toBe(200);
    await env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join(";"));
    try {
      expect(await (await call("/api/account/keys", { cookie })).json()).toMatchObject({ ready: false, keys: [] });
      const made = await call("/api/account/keys", { method: "POST", cookie, json: { name: "Zap", access: "read", pages: "all" } });
      expect(made.status).toBe(503);
      expect(((await made.json()) as { message: string }).message).toBe("API keys are almost ready. Try again in a little while.");
      expect((await call("/api/me", { cookie })).status).toBe(200);
      expect((await call("/api/page", { cookie })).status).toBe(200);
    } finally {
      await restore();
    }
  });

  it("takes OAuth tokens on the REST API, and turns key bearers away", async () => {
    const { makeKey, v1 } = await import("../api");
    const { oauthToken } = await import("../oauth");
    const cookie = await signIn();
    expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("nokey") } })).status).toBe(200);
    const [key, token] = [await makeKey(cookie), await oauthToken(cookie)];
    await env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join(";"));
    try {
      expect((await v1("/pages", token)).status).toBe(200);
      expect((await v1("/pages", key)).status).toBe(401);
    } finally {
      await restore();
    }
  });

  it("says Idempotency-Key is almost ready, and runs writes sent without it", async () => {
    const { makeKey, v1 } = await import("../api");
    const cookie = await signIn();
    expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("nokey") } })).status).toBe(200);
    const key = await makeKey(cookie);
    await env.DB.exec("DROP TABLE api_idempotency");
    try {
      const withKey = await v1("/pages", key, { method: "POST", json: { handle: uniqueHandle("idem") }, headers: { "idempotency-key": "k1" } });
      expect(withKey.status).toBe(503);
      expect(((await withKey.json()) as { message: string }).message).toBe("Idempotency-Key is almost ready. Try again in a little while, or send the request without it.");
      expect((await v1("/pages", key, { method: "POST", json: { handle: uniqueHandle("idem") } })).status).toBe(201);
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `api_idempotency`")))!;
      for (const q of m.queries.filter((q) => q.includes("api_idempotency"))) await env.DB.prepare(q).run();
    }
  });
});

/**
 * Migration 0014 (webhooks) ships before it's applied. Without its tables, webhooks are almost ready: nothing to list,
 * nothing to add, and (once events are sent) nothing sent.
 */
describe("before migration 0014", () => {
  const dropWebhooks = () => env.DB.exec("DROP TABLE webhook_deliveries; DROP TABLE webhook_endpoints");
  const restoreWebhooks = async () => {
    const m = env.TEST_MIGRATIONS.find((x) => /^0014_/.test(x.name))!;
    for (const q of m.queries) await env.DB.prepare(q).run();
  };

  it("says webhooks are almost ready", async () => {
    const { addEndpoint, listEndpoints, webhooksReady } = await import("../../src/worker/services/webhooks");
    const { createPage } = await import("../../src/worker/services/pages");
    const { makeUser } = await import("../helpers");
    const userId = await makeUser();
    const actor = { pageId: (await createPage(db(), userId, uniqueHandle("nohook"))).id, userId, role: "owner" as const };
    await dropWebhooks();
    try {
      expect(await webhooksReady(env)).toBe(false);
      expect(await listEndpoints(env, actor)).toEqual([]);
      await expect(addEndpoint(env, actor, { url: "https://hooks.example.com/a", events: ["order.paid"] })).rejects.toMatchObject({ code: "not_ready" });
    } finally {
      await restoreWebhooks();
    }
  });

  it("keeps the editor and Settings → Webhooks answering without the tables", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("nohk");
    expect((await call("/api/page", { method: "POST", cookie, json: { handle } })).status).toBe(200);
    await dropWebhooks();
    try {
      expect(await (await call("/api/page/webhooks", { cookie })).json()).toMatchObject({ ready: false, endpoints: [] });
      expect((await call("/api/page/webhooks", { method: "POST", cookie, json: { url: "https://hooks.example.com/a", events: ["order.paid"] } })).status).toBe(503);
      expect((await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "Still works" } })).status).toBe(200);
      expect((await call("/api/page/usage", { cookie })).status).toBe(200);
      expect((await call("/api/me", { cookie })).status).toBe(200);
      expect((await call(`/${handle}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } })).status).toBe(200);
      const { runDueDeliveries, pruneDeliveries } = await import("../../src/worker/services/webhooks");
      await expect(runDueDeliveries(env)).resolves.toEqual({ sent: 0, failed: 0, held: 0, expired: 0 });
      await expect(pruneDeliveries(env)).resolves.toEqual({ removed: 0 });
    } finally {
      await restoreWebhooks();
    }
  });

  it("keeps visitors' messages, sign-ups, swaps and claims, and Stripe's events, working without the tables", async () => {
    const { fakeStripe } = await import("../fixtures/stripe");
    const { setStripeFetch } = await import("../../src/worker/payments/stripe/client");
    const { offlineStripeFetch } = await import("../fixtures/stripe");
    const { addProduct, callWith, checkout, connectEvent, mailEnv, orderOf, shop } = await import("../fixtures/store");
    const { ORIGIN } = await import("../helpers");
    const fake = fakeStripe();
    setStripeFetch(fake.fetch);
    setStoreEnabledForTests(true);
    const s = await shop();
    expect((await call("/api/page/visitors", { method: "PUT", cookie: s.cookie, json: { allowSubscribe: true, allowMessages: true } })).status).toBe(200);
    let page = await svc.addBlock(db(), s.pageId, { type: "contact", name: "Rae Lin", email: "rae@example.com" });
    page = await svc.updateBlock(db(), s.pageId, page.blocks.find((b) => b.type === "contact")!.id, { swap: true });
    const free = await addProduct(s, { title: "Free zine", priceCents: null });
    const sessionId = await checkout(s, await addProduct(s));
    fake.paySession(sessionId, { email: "buyer@example.com", state: "OR" });
    const form = (fields: Record<string, string>) => ({ method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(), cf: { country: "US" } }) as RequestInit;
    await dropWebhooks();
    try {
      const { env: e, sent } = mailEnv();
      expect((await callWith(e, `/${s.handle}/message`, form({ fromName: "Sam", fromEmail: "sam@example.com", message: "Hello" }))).status).toBe(200);
      expect((await callWith(e, `/${s.handle}/subscribe`, form({ email: "fan@example.com" }))).status).toBe(200);
      const confirmLink = sent.map((m) => m.text ?? "").join("\n").match(/https:\/\/stomp\.test\/s\/confirm\?t=\S+/)![0];
      expect((await callWith(e, "/s/confirm", form({ t: new URL(confirmLink).searchParams.get("t")! }))).status).toBe(200);
      expect((await callWith(e, `/${s.handle}/swap`, form({ name: "Jordan Lee", email: "jordan@example.com" }))).status).toBe(200);
      expect((await callWith(e, `/${s.handle}/p/${free.slug}/buy`, form({ email: "fan@example.com" }))).status).toBe(303);
      expect((await connectEvent(e, "checkout.session.completed", structuredClone(fake.checkoutSessions.get(sessionId)!), s.account)).status).toBe(200);
      expect((await orderOf(sessionId))!.status).toBe("paid");
    } finally {
      setStripeFetch(offlineStripeFetch);
      setStoreEnabledForTests(false);
      await restoreWebhooks();
    }
  });
});

/**
 * Migration 0016 (Agency: account plans, staff and their invites) ships before it's applied. Without its tables no
 * one has Agency, pages and people work as on the free plan, and buying Agency or adding staff says it's almost ready.
 */
describe("before migration 0016", () => {
  // Children first: nothing references these three but users.
  const TABLES = ["agency_invites", "agency_staff", "account_plans"];
  const drop = () => env.DB.exec(TABLES.map((t) => `DROP TABLE IF EXISTS ${t}`).join(";"));
  const restore = async () => {
    const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `account_plans`")))!;
    for (const q of m.queries) await env.DB.prepare(q).run();
  };

  it("has no Agency in billing, and buying it says it's almost ready", async () => {
    const { platformBilling, NO_AGENCY } = await import("../../src/worker/billing");
    const { makeUser } = await import("../helpers");
    const userId = await makeUser();
    await drop();
    try {
      const billing = platformBilling(env);
      expect(await billing.isAgency(userId)).toBe(false);
      expect(await billing.agencyStatus(userId)).toEqual(NO_AGENCY);
      expect(await billing.agenciesAmong([userId])).toEqual(new Set());
      await expect(billing.startAgencyCheckout({ userId, origin: "https://stomp.test", clients: 3 })).rejects.toMatchObject({
        code: "not_ready",
        message: "Agency is almost ready. Try again in a little while.",
      });
      expect(await billing.setAgencyClients(userId, 4)).toBe("skipped");
      expect(await billing.liveAgencies()).toEqual([]);
    } finally {
      await restore();
    }
  });

  it("makes pages, and sends and accepts invites, as on the free plan", async () => {
    const { makeUser } = await import("../helpers");
    const { invitePerson, acceptInvite } = await import("../../src/worker/services/members");
    const { planFor } = await import("../../src/worker/services/plans");
    const ownerId = await makeUser();
    const helperEmail = `${uniqueHandle("pre")}@example.com`;
    const helper = await makeUser(helperEmail);
    await drop();
    try {
      const page = await svc.newPage(env, ownerId, uniqueHandle("pre"));
      expect(await planFor(env, page.id)).toBe("free");
      const { devLink } = await invitePerson(env, page.id, ownerId, { email: helperEmail, role: "editor" }, "https://stomp.test");
      expect(await acceptInvite(env, helper, new URL(devLink!).searchParams.get("t")!)).toMatchObject({ pageId: page.id });
      const cookie = await signIn();
      expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("pre") } })).status).toBe(200);
    } finally {
      await restore();
    }
  });

  it("has no staff: people reach only their own pages, and adding staff says Agency is almost ready", async () => {
    const { makeUser } = await import("../helpers");
    const { accessiblePages } = await import("../../src/worker/services/members");
    const { inviteStaff } = await import("../../src/worker/services/staff");
    const { giveAgency } = await import("../fixtures/plans");
    const userId = await makeUser();
    await giveAgency(userId);
    const page = await svc.createPage(db(), userId, uniqueHandle("pre"));
    await drop();
    try {
      expect((await accessiblePages(db(), userId)).map((p) => p.pageId)).toEqual([page.id]);
      await expect(inviteStaff(env, userId, `${uniqueHandle("pre")}@example.com`, "https://stomp.test")).rejects.toMatchObject({ code: "not_ready", message: "Agency is almost ready. Try again in a little while." });
    } finally {
      await restore();
    }
  });

  it("shows the account's plan as free, and says buying Agency is almost ready", async () => {
    const cookie = await signIn();
    await drop();
    try {
      const plan = await call("/api/account/plan", { cookie });
      expect(plan.status).toBe(200);
      expect(((await plan.json()) as { agency: { active: boolean } }).agency.active).toBe(false);
      expect((await call("/api/account/plan/checkout", { method: "POST", cookie })).status).toBe(503);
      expect((await call("/api/account/staff", { cookie })).status).toBe(200);
      expect((await call("/api/me", { cookie })).status).toBe(200);
    } finally {
      await restore();
    }
  });

  it("skips the daily Agency job", async () => {
    const { runAgencyBilling } = await import("../../src/worker/services/agency");
    await drop();
    try {
      expect(await runAgencyBilling(env)).toBe("skipped: migration 0016 isn't applied");
    } finally {
      await restore();
    }
  });

  it("answers Agency's Stripe events 503, so Stripe sends them again, and ignores events that don't say whose they are", async () => {
    const subscription = { id: "sub_test_before_0016", object: "subscription", status: "active", items: { data: [] } };
    await drop();
    try {
      expect((await postWebhook("platform", stripeEvent("customer.subscription.updated", { ...subscription, metadata: { account_id: "someone" } }))).status).toBe(503);
      expect((await postWebhook("platform", stripeEvent("customer.subscription.updated", { ...subscription, metadata: {} }))).status).toBe(200);
    } finally {
      await restore();
    }
  });
});

/**
 * Migration 0018 (page_domains, domain_plans) ships before it's applied: pages, the editor and the page sitemap keep
 * working, Settings → Custom domain says it's almost ready, and connecting a domain or buying a domain plan is 503.
 */
describe("before migration 0018", () => {
  const drop = () => env.DB.exec("DROP TABLE page_domains; DROP TABLE domain_plans");
  /** The migration that makes the two tables, found by what it makes (not its number, which moves with main). */
  const restore = async () => {
    const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `page_domains`")))!;
    for (const q of m.queries) await env.DB.prepare(q).run();
  };

  it("keeps pages and the editor working, and says custom domains are almost ready", async () => {
    const { domainCall } = await import("../fixtures/domains");
    const { giveAgency } = await import("../fixtures/plans");
    const { owner } = await import("../api");
    const o = await owner("nodom");
    await giveAgency(o.userId);
    const single = await owner("nodom");
    await drop();
    try {
      const state = await domainCall("/api/page/domain", { cookie: o.cookie });
      expect(state.status).toBe(200);
      expect(await state.json()).toMatchObject({ ready: false, domain: null, plan: { active: false } });
      const put = await domainCall("/api/page/domain", { method: "PUT", cookie: o.cookie, json: { hostname: `www.${uniqueHandle("c")}.org` } });
      expect(put.status).toBe(503);
      expect(((await put.json()) as { message: string }).message).toBe("Custom domains are almost ready. Try again soon.");
      expect((await domainCall("/api/page/domain", { method: "DELETE", cookie: o.cookie })).status).toBe(200);
      expect((await domainCall("/api/page", { cookie: o.cookie })).status).toBe(200);
      expect((await domainCall("/api/page/domain/plan/checkout", { method: "POST", cookie: single.cookie })).status).toBe(503);
      expect((await call(`/${o.handle}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } })).status).toBe(200);
    } finally {
      await restore();
    }
  });

  it("serves pages and the page sitemap, and treats a page's domain as an unknown host", async () => {
    const { domainCall } = await import("../fixtures/domains");
    const { owner } = await import("../api");
    const o = await owner("nodom");
    const hostname = `links.${uniqueHandle("c")}.org`;
    await env.DB.prepare("INSERT INTO page_domains (page_id, hostname, token, status, created_by, created_at) VALUES (?, ?, 'abcdefghij', 'live', ?, ?)").bind(o.page.id, hostname, o.userId, Date.now()).run();
    await drop();
    try {
      const browser = { "user-agent": "Mozilla/5.0 (iPhone)" };
      const page = await domainCall(`/${o.handle}`, { headers: browser });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain(`<link rel="canonical" href="https://stomp.test/${o.handle}"/>`);
      expect((await domainCall("/pages_sitemap.xml")).status).toBe(200);
      // Not a page's domain without the table: an unknown host, which gets nothing of the site.
      const there = await domainCall(`https://${hostname}/`, { headers: browser });
      expect(there.status).toBe(404);
      expect(await there.text()).not.toContain(o.handle);
    } finally {
      await restore();
    }
  });

  it("skips the daily custom domains job", async () => {
    const { runDomainJobs } = await import("../../src/worker/services/domains");
    const { DOMAIN_VARS } = await import("../fixtures/cloudflare");
    await drop();
    try {
      expect(await runDomainJobs({ ...env, ...DOMAIN_VARS } as typeof env, Date.now(), "https://stomp.test")).toBe("skipped: migration 0018 isn't applied");
    } finally {
      await restore();
    }
  });

  it("answers a domain plan's Stripe events 503, so Stripe sends them again", async () => {
    const subscription = { id: "sub_test_before_0018", object: "subscription", status: "active", items: { data: [] } };
    await drop();
    try {
      expect((await postWebhook("platform", stripeEvent("customer.subscription.updated", { ...subscription, metadata: { page_id: "somepage", kind: "domain" } }))).status).toBe(503);
    } finally {
      await restore();
    }
  });
});

/**
 * Migration 0017 (Mailchimp contacts) ships before it's applied. Without its tables, today's connections work as they
 * always did, and choosing contacts or message senders says it's almost ready.
 */
describe("before migration 0017", () => {
  const TABLES = ["connection_job_meta", "connection_backfills", "connection_pages", "account_connections"];
  const drop = () => env.DB.exec(TABLES.map((t) => `DROP TABLE ${t}`).join("; "));
  const restore = async () => {
    const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `connection_backfills`")))!;
    for (const q of m.queries) await env.DB.prepare(q).run();
  };

  it("keeps today's connections, and says contacts are almost ready", async () => {
    const { fakeMailchimp } = await import("../fixtures/mailchimp");
    const { setConnectionFetcher } = await import("../../src/worker/services/connections");
    fakeMailchimp();
    const cookie = await signIn();
    expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("nomc") } })).status).toBe(200);
    const mailchimp = { kind: "mailchimp", values: { apiKey: "abc123-us21", listId: "list1" } };
    expect((await call("/api/page/connections", { method: "POST", cookie, json: mailchimp })).status).toBe(200);
    await drop();
    try {
      const list = (await (await call("/api/page/connections", { cookie })).json()) as { ready: boolean; contactsReady: boolean; connections: { sends: string[] }[] };
      expect(list).toMatchObject({ ready: true, contactsReady: false });
      expect(list.connections).toHaveLength(1);
      expect(list.connections[0]!.sends).toEqual(["subscribers"]);
      expect((await call("/api/page/connections", { method: "POST", cookie, json: mailchimp })).status).toBe(200);
      const swaps = await call("/api/page/connections", { method: "POST", cookie, json: { ...mailchimp, sends: ["swaps"] } });
      expect(swaps.status).toBe(503);
      expect(((await swaps.json()) as { message: string }).message).toBe("Sending contacts to Mailchimp is almost ready. Try again in a little while.");
    } finally {
      setConnectionFetcher(async () => new Response("no network in tests", { status: 503 }));
      await restore();
    }
  });
});

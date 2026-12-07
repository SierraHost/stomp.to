import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { pageMembers } from "../../src/worker/db/schema";
import type { BlockView, PageView } from "../../src/worker/services/pages";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { usageToday } from "../../src/worker/services/usage";
import { json, makeKey, owner, userIdOf, v1, v1With } from "../api";
import { call, db, signIn, uniqueHandle } from "../helpers";
import { oauthToken } from "../oauth";

type Err = { error: string; message: string };
const nextMidnightSeconds = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) / 1000;
};

afterEach(() => setStoreEnabledForTests(null));

describe("signing in to the REST API", () => {
  it("needs a bearer token, and counts nothing it refuses", async () => {
    const o = await owner();
    const none = await v1("/me", null);
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe("Bearer");
    expect(await json(none)).toEqual({ error: "unauthorized", message: 'Send an API key or an OAuth token as "Authorization: Bearer <token>".' });
    const bad = await v1("/me", "nope");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    expect(await json<Err>(bad)).toMatchObject({ error: "invalid_token", message: "That API key or token isn't valid. It may have been revoked or have expired." });
    const cookieOnly = await call("/api/v1/me", { cookie: o.cookie });
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.headers.get("cache-control")).toBe("no-store");
    expect(await usageToday(db(), `api:user:${o.userId}`)).toBe(0);
  });

  it("takes an API key, and says whose it is and what it reaches", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie, { pages: [o.page.id] });
    const me = await v1("/me", key);
    expect(me.status).toBe(200);
    expect(await json(me)).toEqual({ user: { id: o.userId, email: expect.stringContaining("@example.com") }, credential: { kind: "key", name: "Zap", access: "write", pages: [o.handle] } });
  });

  it("takes an OAuth token from an app the person approved", async () => {
    const o = await owner();
    const token = await oauthToken(o.cookie, "Test AI");
    const me = await v1("/me", token);
    expect(me.status).toBe(200);
    expect(await json(me)).toMatchObject({ user: { id: o.userId }, credential: { kind: "oauth", name: "Test AI", access: "write", pages: "all" } });
    expect((await v1("/pages", token)).status).toBe(200);
  });

  it("takes no cookie and sends no CORS headers, even to a preflight", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const res = await v1("/me", key, { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const preflight = await v1("/me", null, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
    expect(preflight.status).toBe(401);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("pages through the REST API", () => {
  it("lists the pages a key reaches, with each one's role, plan and address", async () => {
    const o = await owner();
    const other = (await (await call("/api/page", { method: "POST", cookie: o.cookie, json: { handle: uniqueHandle("api") } })).json()) as PageView;
    const key = await makeKey(o.cookie, { pages: [o.page.id] });
    const list = await json<{ data: { id: string; handle: string; url: string }[]; next: null }>(await v1("/pages", key));
    expect(list).toEqual({ data: [{ id: o.page.id, handle: o.handle, name: o.handle, url: expect.stringMatching(new RegExp(`/${o.handle}$`)), role: "owner", plan: "free", reachable: true, requiresPasskey: false }], next: null });
    expect(JSON.stringify(list)).not.toContain(other.id);
    expect((await json<{ data: unknown[] }>(await v1(`/pages?handle=${o.handle}`, key))).data).toHaveLength(1);
    expect((await json<{ data: unknown[] }>(await v1(`/pages?handle=${other.handle}`, key))).data).toHaveLength(0);
    const one = await v1(`/pages/@${o.handle}`, key);
    expect(one.status).toBe(200);
    expect(await json(one)).toMatchObject({ id: o.page.id, handle: o.handle, url: expect.stringMatching(new RegExp(`/${o.handle}$`)) });
  });

  it("makes a page only with a write key for every page, or an app", async () => {
    const o = await owner();
    const read = await v1("/pages", await makeKey(o.cookie, { access: "read" }), { method: "POST", json: { handle: uniqueHandle("made") } });
    expect(read.status).toBe(403);
    expect(await json(read)).toEqual({ error: "forbidden", message: "This key can only read. Make a key with read and write access in Settings → API keys." });
    const chosen = await v1("/pages", await makeKey(o.cookie, { pages: [o.page.id] }), { method: "POST", json: { handle: uniqueHandle("made") } });
    expect(chosen.status).toBe(403);
    expect(await json(chosen)).toEqual({ error: "forbidden", message: "Only a key for every page you manage can make new pages." });
    const handle = uniqueHandle("made");
    const made = await v1("/pages", await makeKey(o.cookie), { method: "POST", json: { handle } });
    expect(made.status).toBe(201);
    expect(await json(made)).toMatchObject({ handle, url: expect.stringMatching(new RegExp(`/${handle}$`)) });
    expect((await call(`/${handle}/profile.json`)).status).toBe(200);
  });

  it("hides what sold from an editor's key", async () => {
    setStoreEnabledForTests(true);
    const o = await owner();
    const added = await call("/api/page/blocks", { method: "POST", cookie: o.cookie, json: { type: "product", kind: "download", title: "Bread guide", priceCents: null } });
    expect(added.status).toBe(200);
    const editorCookie = await signIn();
    await db().insert(pageMembers).values({ pageId: o.page.id, userId: await userIdOf(editorCookie), role: "editor", addedBy: o.userId, addedAt: Date.now() });
    const product = (page: PageView) => page.blocks.find((b): b is Extract<BlockView, { type: "product" }> => b.type === "product")!;
    expect(product(await json<PageView>(await v1(`/pages/@${o.handle}`, await makeKey(o.cookie)))).sold).toBe(0);
    expect(product(await json<PageView>(await v1(`/pages/@${o.handle}`, await makeKey(editorCookie)))).sold).toBeNull();
  });

  it("answers 404 for a page the key's person doesn't manage, and for an unknown route", async () => {
    const o = await owner();
    const someoneElse = await owner();
    const key = await makeKey(o.cookie);
    const res = await v1(`/pages/@${someoneElse.handle}`, key);
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "not_found", message: "You don't manage that page." });
    const nope = await v1("/nope", key);
    expect(nope.status).toBe(404);
    expect(await json(nope)).toEqual({ error: "not_found", message: "There's no such API route. See /api/docs." });
    expect(await usageToday(db(), `api:user:${o.userId}`)).toBe(0);
  });

  it("refuses a body over 256 KB", async () => {
    const o = await owner();
    const res = await v1(`/pages/@${o.handle}/profile`, await makeKey(o.cookie), { method: "PATCH", json: { bio: "x".repeat(300_000) } });
    expect(res.status).toBe(413);
    expect(await json(res)).toEqual({ error: "too_large", message: "Send at most 256 KB of JSON." });
  });
});

describe("limits on the REST API", () => {
  it("counts each call in the day's count the AI apps use, and says what's left", async () => {
    const o = await owner();
    const res = await v1("/pages", await makeKey(o.cookie));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-ratelimit-limit")).toBe("2000");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("1999");
    expect(res.headers.get("x-ratelimit-reset")).toBe(String(nextMidnightSeconds()));
    expect(res.headers.get("x-ratelimit-minute-limit")).toBe("60");
    expect(Number(res.headers.get("x-ratelimit-minute-remaining"))).toBeLessThanOrEqual(59);
    expect(Number(res.headers.get("x-ratelimit-minute-reset")) * 1000).toBeGreaterThan(Date.now());
    expect(await usageToday(db(), `api:user:${o.userId}`)).toBe(1);
  });

  it("keeps one minute count for a key, whichever pages it calls", async () => {
    const o = await owner();
    const other = (await (await call("/api/page", { method: "POST", cookie: o.cookie, json: { handle: uniqueHandle("api") } })).json()) as PageView;
    for (const id of [o.page.id, other.id]) {
      await env.DB.prepare("INSERT INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_rpm', 'sub_rpm', 'active', ?)").bind(id, Date.now() + 86_400_000).run();
    }
    const key = await makeKey(o.cookie);
    const { keys } = (await (await call("/api/account/keys", { cookie: o.cookie })).json()) as { keys: { id: string }[] };
    const patch = { PLAN_LIMITS: '{"pro":{"apiCallsPerMinute":300}}' };
    expect((await v1With(patch, `/pages/@${o.handle}`, key)).status).toBe(200);
    const second = await v1With(patch, `/pages/${other.id}`, key);
    expect(second.status).toBe(200);
    expect(second.headers.get("x-ratelimit-minute-limit")).toBe("300");
    const rows = (await env.DB.prepare("SELECT key, count FROM usage_counters WHERE key LIKE ?").bind(`rpm:key:${keys[0]!.id}%`).all<{ key: string; count: number }>()).results;
    expect(new Set(rows.map((r) => r.key))).toEqual(new Set([`rpm:key:${keys[0]!.id}`]));
    expect(rows.reduce((n, r) => n + r.count, 0)).toBe(2);
  });

  it("counts refused calls toward the minute, not the day, so a key can't loop on them", async () => {
    const o = await owner();
    const someoneElse = await owner();
    const key = await makeKey(o.cookie, { access: "read" });
    const patch = { PLAN_LIMITS: '{"free":{"apiCallsPerMinute":2}}' };
    const statuses: number[] = [];
    for (let i = 0; i < 5 && !statuses.includes(429); i++) {
      const res = await v1With(patch, `/pages/@${someoneElse.handle}`, key);
      statuses.push(res.status);
      expect(res.headers.get("x-ratelimit-minute-limit")).toBe("2");
    }
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s !== 429).every((s) => s === 404)).toBe(true);
    const forbidden = await v1With({}, "/pages", key, { method: "POST", json: { handle: uniqueHandle("ro") } });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("x-ratelimit-minute-limit")).toBe("60");
    expect(await usageToday(db(), `api:user:${o.userId}`)).toBe(0);
  });

  it("slows a key down past its calls a minute", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const patch = { PLAN_LIMITS: '{"free":{"apiCallsPerMinute":2}}' };
    // Five calls span at most two minutes, so at least three fall in one of them.
    let refused: Response | undefined;
    for (let i = 0; i < 5 && !refused; i++) {
      const res = await v1With(patch, "/me", key);
      if (res.status === 429) refused = res;
      else expect(res.status).toBe(200);
    }
    expect(refused).toBeDefined();
    const wait = Number(refused!.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
    expect(refused!.headers.get("x-ratelimit-minute-limit")).toBe("2");
    expect(refused!.headers.get("x-ratelimit-minute-remaining")).toBe("0");
    // The day's numbers stay in X-RateLimit-*.
    expect(refused!.headers.get("x-ratelimit-limit")).toBe("2000");
    const body = await json<Err>(refused!);
    expect(body.error).toBe("rate_limited");
    expect(body.message).toMatch(/^Slow down: this key can make 2 calls a minute\. Try again in \d+ seconds?\.$/);
  });

  it("stops at the day's calls, which AI apps share", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const patch = { PLAN_LIMITS: '{"free":{"apiCallsPerDay":1}}' };
    expect((await v1With(patch, "/me", key)).status).toBe(200);
    const second = await v1With(patch, "/me", key);
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(second.headers.get("x-ratelimit-reset")).toBe(String(nextMidnightSeconds()));
    expect((await json<Err>(second)).message).toMatch(/^This account has used its 1 API and AI-app call for today\. They start again at midnight UTC\./);
  });

  it("never counts the editor", async () => {
    const o = await owner();
    expect((await call("/api/page", { cookie: o.cookie })).status).toBe(200);
    expect(await usageToday(db(), `api:user:${o.userId}`)).toBe(0);
  });
});

describe("the REST API and the site's routes", () => {
  it("keeps /api/v1 apart from the editor API", async () => {
    const o = await owner();
    // A DELETE from a script, with no content type and no Origin, isn't refused as a cross-site form post.
    const res = await v1(`/pages/@${o.handle}/blocks/${newId()}`, await makeKey(o.cookie), { method: "DELETE" });
    expect(res.status).not.toBe(403);
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});

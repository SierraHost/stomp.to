import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import * as svc from "../../src/worker/services/pages";
import { newRelease } from "../../src/worker/services/releases";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { setVisitorSettings } from "../../src/worker/services/visitors";
import { NOT_HUMAN, setTurnstileFetcher, SITEVERIFY_URL, verifyTurnstile } from "../../src/worker/services/turnstile";
import { addProduct, callWith, shop } from "../fixtures/store";
import { fakeStripe, offlineStripeFetch } from "../fixtures/stripe";
import { call, db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

const SITE_KEY = "0x4AAAAAAAtest-site";
const SECRET = "0x4AAAAAAAtest-secret";
const HOST = new URL(ORIGIN).hostname;
/** The test env with Turnstile on. */
const on = (extra: Partial<Env> = {}) => ({ ...env, TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET_KEY: SECRET, ...extra }) as Env;
const NO_KEYS = { TURNSTILE_SITE_KEY: undefined, TURNSTILE_SECRET_KEY: undefined };

type Asked = { secret: string; response: string; remoteip: string | null; signal: boolean };
let asked: Asked[] = [];
let spent = new Set<string>();
/**
 * Siteverify as Cloudflare answers it. Tokens: "human:<action>" passes for that action on stomp.test,
 * "human:<action>@<host>" on another host; "human:<action>#<n>" works once, like a real token; anything else is
 * turned down.
 */
const siteverify: typeof fetch = async (input, init) => {
  expect(String(input)).toBe(SITEVERIFY_URL);
  const form = new URLSearchParams(String(init?.body ?? ""));
  const response = form.get("response") ?? "";
  asked.push({ secret: form.get("secret") ?? "", response, remoteip: form.get("remoteip"), signal: init?.signal instanceof AbortSignal });
  const m = /^human:([\w-]+)(?:@([^#]+))?(#\w+)?$/.exec(response);
  if (m && m[3] && spent.has(response)) return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
  if (m && m[3]) spent.add(response);
  if (m) return Response.json({ success: true, action: m[1], hostname: m[2] ?? HOST, challenge_ts: new Date().toISOString(), "error-codes": [] });
  return Response.json({ success: false, "error-codes": [response ? "invalid-input-response" : "missing-input-response"] });
};

/** Turned-down tokens are logged (console.warn); kept out of the test output, and here for tests to read. */
let warned: string[] = [];
beforeEach(() => {
  asked = [];
  spent = new Set();
  warned = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warned.push(args.map(String).join(" ")));
  setTurnstileFetcher(siteverify);
});
afterEach(() => {
  setTurnstileFetcher(async () => new Response("no network in tests", { status: 503 }));
  vi.restoreAllMocks();
});

/** Siteverify problems are logged; keeps them out of the test output and returns them. */
function quiet(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  return lines;
}

const form = (e: Env, path: string, fields: Record<string, string>, init: RequestInit = {}) =>
  callWith(e, path, { method: "POST", ...init, headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...init.headers }, body: new URLSearchParams(fields).toString() });
const decode = (html: string) => html.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

describe("verifyTurnstile", () => {
  it("is off, and asks nobody, until both keys are set", async () => {
    expect(await verifyTurnstile({}, "human:login", "203.0.113.9", "login")).toBe("off");
    expect(await verifyTurnstile({ TURNSTILE_SITE_KEY: SITE_KEY }, "", null)).toBe("off");
    expect(await verifyTurnstile({ TURNSTILE_SECRET_KEY: SECRET }, "", null)).toBe("off");
    expect(await verifyTurnstile({ TURNSTILE_SITE_KEY: " ", TURNSTILE_SECRET_KEY: SECRET }, "", null)).toBe("off");
    expect(asked).toEqual([]);
  });

  it("passes a token Siteverify vouches for, for this action and hostname", async () => {
    expect(await verifyTurnstile(on(), "human:login", "203.0.113.9", "login", HOST)).toBe("passed");
    expect(asked).toEqual([{ secret: SECRET, response: "human:login", remoteip: "203.0.113.9", signal: true }]);
    expect(await verifyTurnstile(on(), "human:login", null, "login", HOST)).toBe("passed");
    expect(asked[1]!.remoteip).toBeNull();
  });

  it("turns down missing, rejected and borrowed tokens", async () => {
    expect(await verifyTurnstile(on(), "bot", null, "login", HOST)).toBe("failed");
    expect(await verifyTurnstile(on(), undefined, null, "login", HOST)).toBe("failed");
    expect(await verifyTurnstile(on(), 42, null, "login", HOST)).toBe("failed");
    // A missing token still goes to Siteverify (if Cloudflare is down, no widget could have made one).
    expect(asked.map((a) => a.response)).toEqual(["bot", "", ""]);
    // Made for another form, or on another site with our public key.
    expect(await verifyTurnstile(on(), "human:subscribe", null, "login", HOST)).toBe("failed");
    expect(await verifyTurnstile(on(), "human:login@evil.example", null, "login", HOST)).toBe("failed");
    // Longer than any token: refused without asking.
    const before = asked.length;
    expect(await verifyTurnstile(on(), "x".repeat(2049), null, "login", HOST)).toBe("failed");
    expect(asked.length).toBe(before);
  });

  it("logs every turned-down token with its form and reason, never the token or the IP", async () => {
    await verifyTurnstile(on(), "bot-token-123", "203.0.113.9", "subscribe", HOST);
    await verifyTurnstile(on(), "human:login", "203.0.113.9", "subscribe", HOST);
    await verifyTurnstile(on(), "human:subscribe@evil.example", null, "subscribe", HOST);
    await verifyTurnstile(on(), "human:subscribe#1", null, "subscribe", HOST);
    await verifyTurnstile(on(), "human:subscribe#1", null, "subscribe", HOST);
    await verifyTurnstile(on(), "x".repeat(3000), null, "subscribe", HOST);
    expect(warned).toEqual([
      "Turnstile: turned down the subscribe form: invalid-input-response.",
      "Turnstile: turned down the subscribe form: made for the login form.",
      "Turnstile: turned down the subscribe form: made on evil.example.",
      "Turnstile: turned down the subscribe form: timeout-or-duplicate.",
      "Turnstile: turned down the subscribe form: token too long.",
    ]);
    expect(warned.join("\n")).not.toContain("bot-token-123");
    expect(warned.join("\n")).not.toContain("203.0.113.9");
  });

  it("lets the form through when Siteverify can't answer, and logs it", async () => {
    const lines = quiet();
    setTurnstileFetcher(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    expect(await verifyTurnstile(on(), "human:login", null, "login", HOST)).toBe("unchecked");
    setTurnstileFetcher(async () => new Response("Bad gateway", { status: 502 }));
    expect(await verifyTurnstile(on(), "human:login", null, "login", HOST)).toBe("unchecked");
    setTurnstileFetcher(async () => new Response("<html>oops</html>", { status: 200 }));
    expect(await verifyTurnstile(on(), "human:login", null, "login", HOST)).toBe("unchecked");
    setTurnstileFetcher(async () => Response.json({ success: false, "error-codes": ["internal-error"] }));
    expect(await verifyTurnstile(on(), "bot", null, "login", HOST)).toBe("unchecked");
    // A wrong secret is our problem, not the visitor's.
    setTurnstileFetcher(async () => Response.json({ success: false, "error-codes": ["invalid-input-secret"] }));
    expect(await verifyTurnstile(on(), "bot", null, "login", HOST)).toBe("unchecked");
    expect(lines).toHaveLength(5);
    expect(lines.join("\n")).toContain("TURNSTILE_SECRET_KEY");
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("takes Cloudflare's test secrets at their word (they report example.com and no action)", async () => {
    setTurnstileFetcher(async () => Response.json({ success: true, hostname: "example.com", "error-codes": [] }));
    expect(await verifyTurnstile(on({ TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" }), "XXXX.DUMMY.TOKEN.XXXX", null, "login", HOST)).toBe("passed");
    expect(await verifyTurnstile(on(), "XXXX.DUMMY.TOKEN.XXXX", null, "login", HOST)).toBe("failed");
  });
});

describe("sign-in requests", () => {
  const request = (e: Env, body: Record<string, unknown>) =>
    callWith(e, "/api/auth/request", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("tell the sign-in page the site key, or null while Turnstile is off", async () => {
    expect(await (await callWith(on(), "/api/auth/turnstile")).json()).toEqual({ siteKey: SITE_KEY });
    expect(await (await call("/api/auth/turnstile")).json()).toEqual({ siteKey: null });
    expect(await (await callWith(on({ TURNSTILE_SECRET_KEY: undefined }), "/api/auth/turnstile")).json()).toEqual({ siteKey: null });
  });

  it("need a passing token while Turnstile is on", async () => {
    const email = `${uniqueHandle("ts")}@example.com`;
    const none = await request(on(), { email });
    expect(none.status).toBe(403);
    expect(await none.json()).toEqual({ error: "not_human", message: NOT_HUMAN });
    expect((await request(on(), { email, turnstile: "bot" })).status).toBe(403);
    expect((await request(on(), { email, turnstile: "human:subscribe" })).status).toBe(403);
    const ok = await request(on(), { email, turnstile: "human:login" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { devLink?: string }).devLink).toContain("/auth/verify?token=");
  });

  it("go through without a token while Turnstile is off, or when Siteverify is down", async () => {
    const email = `${uniqueHandle("ts")}@example.com`;
    expect((await request({ ...env, ...NO_KEYS } as Env, { email })).status).toBe(200);
    expect(asked).toEqual([]);
    quiet();
    setTurnstileFetcher(async () => {
      throw new TypeError("Network connection lost.");
    });
    expect((await request(on(), { email })).status).toBe(200);
  });
});

/** A page taking subscribers and messages, with an upcoming release (its "Remind me" form). */
async function formsPage() {
  const page = await svc.createPage(db(), await makeUser(), uniqueHandle("ts"));
  await svc.updateProfile(db(), page.id, { displayName: "Maya" });
  const release = { type: "music" as const, title: "Glass Garden", artist: "Maya", kind: "track" as const, releaseAt: new Date(Date.now() + 3 * 86_400_000).toISOString() };
  const updated = await svc.addBlock(db(), page.id, { ...release, ...newRelease(release) });
  return { page: updated, blockId: updated.blocks[0]!.id };
}

describe("the forms on public pages", () => {
  it("get a quiet box, and the page one small loader, only while Turnstile is on", async () => {
    const { page } = await formsPage();
    const html = await (await callWith(on(), `/${page.handle}`)).text();
    // Each form gets a hidden field for its token; the widget itself is made by the script, at the end of <body>.
    expect(html).toContain('<input type="hidden" class="cf-ts" name="cf-turnstile-response" data-action="subscribe" autocomplete="off"/>');
    expect(html).toContain('<input type="hidden" class="cf-ts" name="cf-turnstile-response" data-action="remind" autocomplete="off"/>');
    expect(html).toContain('"response-field": false');
    // Cloudflare's script loads when a form is first used, from the one loader on the page.
    expect(html.match(/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/g)).toHaveLength(1);
    expect(html).not.toMatch(/<script[^>]+challenges\.cloudflare\.com/);
    expect(html).toMatch(/stompTurnstileReady[\s\S]*<\/script>\s*<\/body>/);
    expect(html).toContain(JSON.stringify(SITE_KEY));
    expect(html).toContain("interaction-only");
    expect(html).not.toContain(SECRET);

    const off = await (await call(`/${page.handle}`)).text();
    expect(off).not.toContain("cf-ts");
    expect(off).not.toContain("challenges.cloudflare.com");
  });

  it("leave pages without forms exactly as they were", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("ts"));
    await svc.updateProfile(db(), page.id, { displayName: "Quiet" });
    await setVisitorSettings(db(), page.id, { allowSubscribe: false, allowMessages: false });
    await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
    const withKeys = await (await callWith(on(), `/${page.handle}`)).text();
    const without = await (await callWith({ ...env, ...NO_KEYS } as Env, `/${page.handle}`)).text();
    expect(withKeys).not.toContain("cf-ts");
    expect(withKeys).not.toContain("challenges.cloudflare.com");
    expect(withKeys.length).toBe(without.length);
  });

  it("subscribe: refuses a missing or rejected token, kindly, and takes a passing one", async () => {
    const { page } = await formsPage();
    const none = await form(on(), `/${page.handle}/subscribe`, { email: "fan@example.com" });
    expect(none.status).toBe(403);
    expect(decode(await none.text())).toContain("We couldn't check that you're a person. Go back and try again.");
    expect((await form(on(), `/${page.handle}/subscribe`, { email: "fan@example.com", "cf-turnstile-response": "bot" })).status).toBe(403);
    const ok = await form(on(), `/${page.handle}/subscribe`, { email: "fan@example.com", "cf-turnstile-response": "human:subscribe" }, { headers: { "cf-connecting-ip": "203.0.113.9" } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Almost there");
    expect(asked.at(-1)).toMatchObject({ response: "human:subscribe", remoteip: "203.0.113.9" });
  });

  it("subscribe: goes through when Siteverify is down (rate limits still apply)", async () => {
    const { page } = await formsPage();
    quiet();
    setTurnstileFetcher(async () => new Response("unavailable", { status: 503 }));
    const res = await form(on(), `/${page.handle}/subscribe`, { email: "fan@example.com" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Almost there");
  });

  it("the honeypot still answers bots before any check", async () => {
    const { page } = await formsPage();
    const res = await form(on(), `/${page.handle}/subscribe`, { email: "fan@example.com", website: "spam.example" });
    expect(res.status).toBe(200);
    expect(asked).toEqual([]);
  });

  it("remind me", async () => {
    const { page, blockId } = await formsPage();
    expect((await form(on(), `/${page.handle}/remind`, { block: blockId, email: "fan@example.com" })).status).toBe(403);
    expect((await form(on(), `/${page.handle}/remind`, { block: blockId, email: "fan@example.com", "cf-turnstile-response": "human:subscribe" })).status).toBe(403);
    const ok = await form(on(), `/${page.handle}/remind`, { block: blockId, email: "fan@example.com", "cf-turnstile-response": "human:remind" });
    expect(ok.status).toBe(200);
    expect(decode(await ok.text())).toContain("You're on the list");
  });

  it("send a message: a refused check brings the form back with what was typed", async () => {
    const { page } = await formsPage();
    const values = { fromName: "Ana", fromEmail: "ana@example.com", message: "Loved the new song, a long note I'd hate to type again." };
    const page1 = await callWith(on(), `/${page.handle}/message`);
    expect(await page1.text()).toContain('data-action="message"');
    const refused = await form(on(), `/${page.handle}/message`, values);
    expect(refused.status).toBe(403);
    const html = decode(await refused.text());
    expect(html).toContain(NOT_HUMAN);
    expect(html).toContain(values.message);
    expect(html).toContain('value="ana@example.com"');
    const ok = await form(on(), `/${page.handle}/message`, { ...values, "cf-turnstile-response": "human:message" });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Message sent");
  });

  it("report: a refused check brings the form back with what was typed", async () => {
    const { page } = await formsPage();
    expect(await (await callWith(on(), `/report?handle=${page.handle}`)).text()).toContain('data-action="report"');
    const fields = { handle: page.handle, reason: "Scam or phishing", details: "Sells fake tickets.", contact: "me@example.com" };
    const refused = await form(on(), "/report", fields);
    expect(refused.status).toBe(403);
    const html = decode(await refused.text());
    expect(html).toContain(NOT_HUMAN);
    expect(html).toContain("Sells fake tickets.");
    expect(html).toContain('value="me@example.com"');
    const ok = await form(on(), "/report", { ...fields, "cf-turnstile-response": "human:report" });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Report sent");
  });
});

describe("the store's forms", () => {
  beforeEach(() => {
    setStripeFetch(fakeStripe().fetch);
    setStoreEnabledForTests(true);
  });
  afterEach(() => {
    setStripeFetch(offlineStripeFetch);
    setStoreEnabledForTests(false);
  });

  it("the buy sheet: a refused check shows the sheet again with a note", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Free zine", priceCents: null });
    const sheet = await (await callWith(on(), `/${s.handle}/p/${p.slug}`)).text();
    expect(sheet).toContain('data-action="buy"');
    const buy = (fields: Record<string, string>) => form(on(), `/${s.handle}/p/${p.slug}/buy`, fields, { cf: { country: "US" } } as RequestInit);
    const refused = await buy({ email: "fan@example.com" });
    expect(refused.status).toBe(403);
    const html = decode(await refused.text());
    expect(html).toContain(NOT_HUMAN);
    expect(html).toContain('value="fan@example.com"');
    const ok = await buy({ email: "fan@example.com", "cf-turnstile-response": "human:buy" });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toContain(`/${s.handle}/thanks?order=`);
  });

  it("the buy sheet: sent twice, it still opens one checkout (the spent token is refused, the sheet's nonce kept)", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const sheet = await (await callWith(on(), `/${s.handle}/p/${p.slug}`, { cf: { country: "US" } } as RequestInit)).text();
    const nonce = /name="nonce" value="([^"]+)"/.exec(sheet)![1]!;
    const buy = (token: string) => form(on(), `/${s.handle}/p/${p.slug}/buy`, { nonce, policy: "1", "cf-turnstile-response": token }, { cf: { country: "US" } } as RequestInit);
    const first = await buy("human:buy#1");
    expect(first.status).toBe(303);
    const checkout = first.headers.get("location");
    const twice = await buy("human:buy#1");
    expect(twice.status).toBe(403);
    expect(decode(await twice.text())).toContain(`name="nonce" value="${nonce}"`);
    expect(warned).toContain("Turnstile: turned down the buy form: timeout-or-duplicate.");
    // Sent again with a fresh token, the same sheet goes to the checkout it already opened.
    const again = await buy("human:buy#2");
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe(checkout);
  });

  it("the purchases library: asking for a code and sending it", async () => {
    const email = `${uniqueHandle("fan")}@example.com`;
    const page1 = await (await callWith(on(), "/purchases")).text();
    expect(page1).toContain('data-action="purchases"');
    const refused = await form(on(), "/purchases", { email });
    expect(refused.status).toBe(403);
    expect(decode(await refused.text())).toContain(NOT_HUMAN);
    const asked1 = await form(on(), "/purchases", { email, "cf-turnstile-response": "human:purchases" });
    expect(asked1.status).toBe(200);
    const codePage = await asked1.text();
    expect(codePage).toContain('data-action="purchases-code"');
    // Nothing was bought with this email, so any code is wrong: the check passing is what changes the answer.
    // A refused check brings back the code form, for the same email.
    const refusedCode = await form(on(), "/purchases/code", { email, code: "123456" });
    expect(refusedCode.status).toBe(403);
    const again = decode(await refusedCode.text());
    expect(again).toContain(NOT_HUMAN);
    expect(again).toContain(`name="email" value="${email}"`);
    expect(again).toContain('data-action="purchases-code"');
    const checked = await form(on(), "/purchases/code", { email, code: "123456", "cf-turnstile-response": "human:purchases-code" });
    expect(checked.status).toBe(400);
    expect(asked.map((a) => a.response)).toEqual(["", "human:purchases", "", "human:purchases-code"]);
  });
});

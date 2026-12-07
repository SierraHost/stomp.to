import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { wrongHostUrl } from "../../src/app/api";
import { setTurnstileFetcher } from "../../src/worker/services/turnstile";
import { owner } from "../api";
import { domainCall } from "../fixtures/domains";
import { call, uniqueHandle } from "../helpers";

const SITE = "https://stomp.test";
const TURNSTILE = { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" };

afterEach(() => setTurnstileFetcher(async () => new Response("no network in tests", { status: 503 })));

/** Siteverify that says yes to tokens "human:<action>". */
function turnstilePasses() {
  setTurnstileFetcher(async (_url, init) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    const token = body.get("response") ?? "";
    const action = token.startsWith("human:") ? token.slice(6) : null;
    return Response.json(action ? { success: true, action, hostname: "stomp.test" } : { success: false, "error-codes": ["invalid-input-response"] });
  });
}

/** A page with sign-ups on and its own live domain. */
async function pageWithDomain() {
  const o = await owner("form");
  expect((await call("/api/page/visitors", { method: "PUT", cookie: o.cookie, json: { allowSubscribe: true } })).status).toBe(200);
  const hostname = `links.${uniqueHandle("client")}.org`;
  await env.DB.prepare("INSERT INTO page_domains (page_id, hostname, token, cf_id, status, created_by, created_at, live_at) VALUES (?, ?, 'abcdefghij', 'cfh_test', 'live', ?, ?, ?)")
    .bind(o.page.id, hostname, o.userId, Date.now(), Date.now())
    .run();
  return { ...o, hostname };
}

const subscribers = async (pageId: string) => (await env.DB.prepare("SELECT email FROM subscribers WHERE page_id = ?").bind(pageId).all<{ email: string }>()).results.map((r) => r.email);

/** A form post to the main host, as a browser sends it from `from` (an origin), cross-site unless it's the site's. */
const post = (path: string, fields: Record<string, string>, from: string, extra: Record<string, string> = {}, turnstile = true) =>
  domainCall(path, {
    method: "POST",
    headers: { origin: from, "sec-fetch-site": from === SITE ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded", ...extra },
    body: new URLSearchParams(fields).toString(),
    env: turnstile ? TURNSTILE : {},
  });

describe("visitor forms from a page's own domain", () => {
  it("with Turnstile on, asks for one more tap on the main host, with what was typed", async () => {
    const d = await pageWithDomain();
    const res = await post(`/${d.handle}/subscribe`, { email: "ana@example.com", website: "" }, `https://${d.hostname}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("One more step");
    expect(html).toContain('<input type="hidden" name="email" value="ana@example.com"/>');
    expect(html).toContain('name="cf-turnstile-response"');
    expect(html).toContain(`action="/${d.handle}/subscribe"`);
    expect(await subscribers(d.page.id)).toEqual([]);

    // The tap: the same form, from the main host, with the check.
    turnstilePasses();
    const done = await post(`/${d.handle}/subscribe`, { email: "ana@example.com", "cf-turnstile-response": "human:subscribe" }, SITE);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Almost there");
    expect(await subscribers(d.page.id)).toEqual(["ana@example.com"]);
  });

  it("with Turnstile off, takes the post from the domain at once", async () => {
    const d = await pageWithDomain();
    const res = await post(`/${d.handle}/subscribe`, { email: "ben@example.com" }, `https://${d.hostname}`, {}, false);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Almost there");
    expect(await subscribers(d.page.id)).toEqual(["ben@example.com"]);
  });

  it("still refuses posts from any other site, another page's domain included", async () => {
    const d = await pageWithDomain();
    const other = await pageWithDomain();
    expect((await post(`/${d.handle}/subscribe`, { email: "cy@example.com" }, "https://evil.example.net")).status).toBe(403);
    expect((await post(`/${d.handle}/subscribe`, { email: "cy@example.com" }, `https://${other.hostname}`)).status).toBe(403);
    expect((await post(`/${d.handle}/subscribe`, { email: "cy@example.com" }, `http://${d.hostname}`)).status).toBe(403);
    // A pending domain isn't the page's yet.
    await env.DB.prepare("UPDATE page_domains SET status = 'pending' WHERE page_id = ?").bind(d.page.id).run();
    expect((await post(`/${d.handle}/subscribe`, { email: "cy@example.com" }, `https://${d.hostname}`)).status).toBe(403);
    // Only the forms the domain shows: a message can't come from it.
    await env.DB.prepare("UPDATE page_domains SET status = 'live' WHERE page_id = ?").bind(d.page.id).run();
    expect((await post(`/${d.handle}/message`, { fromName: "Cy", fromEmail: "cy@example.com", message: "Hi" }, `https://${d.hostname}`)).status).toBe(403);
    expect(await subscribers(d.page.id)).toEqual([]);
  });

  it("asks for the same step before a release reminder", async () => {
    const d = await pageWithDomain();
    const releaseAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const added = await call("/api/page/blocks", { method: "POST", cookie: d.cookie, json: { type: "music", title: "Soon", artist: "Maya", releaseAt } });
    expect(added.status).toBe(200);
    const block = ((await added.json()) as { blocks: { id: string }[] }).blocks[0]!.id;
    const res = await post(`/${d.handle}/remind`, { block, email: "dee@example.com" }, `https://${d.hostname}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("One more step");
    expect(html).toContain(">Remind me<");
    expect(html).toContain(`action="/${d.handle}/remind"`);
    expect(html).toContain(`<input type="hidden" name="block" value="${block}"/>`);
  });
});

describe("the editor opened on a page's domain", () => {
  it("moves to the site's editor when the API says it's on the wrong host", () => {
    expect(wrongHostUrl(421, { error: "wrong_host", url: "https://stomp.test/edit" })).toBe("https://stomp.test/edit");
    expect(wrongHostUrl(404, {})).toBeNull();
    expect(wrongHostUrl(421, { error: "wrong_host", url: "javascript:alert(1)" })).toBeNull();
    expect(wrongHostUrl(400, { error: "wrong_host", url: "https://stomp.test/edit" })).toBeNull();
  });
});

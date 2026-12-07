import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routeOnDomain } from "../../src/worker/domainHost";
import { qrSvg } from "../../src/worker/render/qr";
import * as svc from "../../src/worker/services/pages";
import { owner } from "../api";
import { domainCall } from "../fixtures/domains";
import { call, db, uniqueHandle } from "../helpers";

const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" };
const MCP = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const SITE = "https://stomp.test";

afterEach(() => vi.restoreAllMocks());

/** A page named Maya Lin with a link and sign-ups on, and its own domain (`status`) at `name.<random>.org`. */
async function pageWithDomain(status: "live" | "pending" = "live", name = "links") {
  const o = await owner("own");
  await svc.updateProfile(db(), o.page.id, { displayName: "Maya Lin" });
  await svc.addBlock(db(), o.page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
  expect((await call("/api/page/visitors", { method: "PUT", cookie: o.cookie, json: { allowSubscribe: true } })).status).toBe(200);
  const hostname = `${name}.${uniqueHandle("client")}.org`;
  await env.DB.prepare("INSERT INTO page_domains (page_id, hostname, token, cf_id, status, created_by, created_at, checked_at, live_at) VALUES (?, ?, 'abcdefghij', 'cfh_test', ?, ?, ?, ?, ?)")
    .bind(o.page.id, hostname, status, o.userId, Date.now(), Date.now(), status === "live" ? Date.now() : null)
    .run();
  return { ...o, hostname, at: (path: string) => `https://${hostname}${path}` };
}

describe("routeOnDomain", () => {
  it("maps the page's own paths, sends its other screens and the site's routes to the main host, and nothing else", () => {
    const h = "maya";
    expect(routeOnDomain("GET", "/", h)).toEqual({ kind: "serve", path: "/maya" });
    expect(routeOnDomain("GET", "/maya", h)).toEqual({ kind: "home" });
    expect(routeOnDomain("GET", "/maya/", h)).toEqual({ kind: "home" });
    expect(routeOnDomain("GET", "/llms.txt", h)).toEqual({ kind: "serve", path: "/maya/llms.txt" });
    expect(routeOnDomain("GET", "/maya/llms.txt", h)).toEqual({ kind: "serve", path: "/maya/llms.txt" });
    expect(routeOnDomain("POST", "/mcp", h)).toEqual({ kind: "serve", path: "/maya/mcp" });
    expect(routeOnDomain("POST", "/unlock/b123", h)).toEqual({ kind: "serve", path: "/maya/unlock/b123" });
    expect(routeOnDomain("POST", "/t/c", h)).toEqual({ kind: "serve", path: "/t/c" });
    expect(routeOnDomain("GET", "/media/avatars/x.webp", h)).toEqual({ kind: "serve", path: "/media/avatars/x.webp" });
    expect(routeOnDomain("GET", "/kit", h)).toEqual({ kind: "main", path: "/maya/kit" });
    expect(routeOnDomain("GET", "/p/mug", h)).toEqual({ kind: "main", path: "/maya/p/mug" });
    expect(routeOnDomain("POST", "/kit", h)).toEqual({ kind: "none" });
    expect(routeOnDomain("POST", "/subscribe", h)).toEqual({ kind: "none" });
    expect(routeOnDomain("GET", "/report", h)).toEqual({ kind: "main", path: "/report" });
    expect(routeOnDomain("POST", "/report", h)).toEqual({ kind: "none" });
    expect(routeOnDomain("GET", "/nope", h)).toEqual({ kind: "none" });
    expect(routeOnDomain("GET", "/otherpage", h)).toEqual({ kind: "none" });
    expect(routeOnDomain("GET", "/api/me", h)).toEqual({ kind: "wrongHost" });
    expect(routeOnDomain("GET", "/.well-known/oauth-authorization-server", h)).toEqual({ kind: "none" });
    expect(routeOnDomain("GET", "/robots.txt", h)).toEqual({ kind: "robots" });
    expect(routeOnDomain("GET", "/sitemap.xml", h)).toEqual({ kind: "sitemap" });
  });
});

describe("a page on its own domain", () => {
  it("serves the page at /, pointing search and sharing at the domain, with forms that post to the main host and no Turnstile", async () => {
    const d = await pageWithDomain();
    const res = await domainCall(d.at("/"), { headers: browser, env: { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Maya Lin");
    expect(html).toContain(`<link rel="canonical" href="https://${d.hostname}/"/>`);
    expect(html).toContain(`<meta property="og:url" content="https://${d.hostname}/"/>`);
    expect(html).toContain(`action="${SITE}/${d.handle}/subscribe"`);
    expect(html).not.toContain("challenges.cloudflare.com");
    expect(html).not.toContain("cf-turnstile-response");
    expect(html).toContain(`"url": "https://${d.hostname}"`);
    // No session cookie ever comes from a page's domain.
    expect(res.headers.get("set-cookie") ?? "").not.toContain("stomp_session");
  });

  it("sends the page's other screens and the site's routes to the main host, and refuses the editor's API", async () => {
    const d = await pageWithDomain();
    const home = await domainCall(d.at(`/${d.handle}?a=1`));
    expect(home.status).toBe(301);
    expect(home.headers.get("location")).toBe("/?a=1");
    const kit = await domainCall(d.at("/kit"));
    expect(kit.status).toBe(302);
    expect(kit.headers.get("location")).toBe(`${SITE}/${d.handle}/kit`);
    const report = await domainCall(d.at(`/report?handle=${d.handle}`));
    expect(report.status).toBe(302);
    expect(report.headers.get("location")).toBe(`${SITE}/report?handle=${d.handle}`);
    expect((await domainCall(d.at("/nope"))).status).toBe(404);
    const api = await domainCall(d.at("/api/me"));
    expect(api.status).toBe(421);
    expect(await api.json()).toEqual({ error: "wrong_host", message: `Open the editor at ${SITE}/edit.`, url: `${SITE}/edit` });
    expect((await domainCall(d.at("/oauth/token"), { method: "POST", body: "grant_type=x", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(404);
    expect((await domainCall(d.at("/.well-known/oauth-authorization-server"))).status).toBe(404);
  });

  it("answers AI agents at the domain: llms.txt, profile.json and the visitor MCP server, without sign-in", async () => {
    const d = await pageWithDomain();
    const llms = await (await domainCall(d.at("/llms.txt"))).text();
    expect(llms).toContain(`https://${d.hostname}/mcp`);
    expect(llms).toContain("Maya Lin");
    const profile = (await (await domainCall(d.at("/profile.json"))).json()) as { url: string; mcp: string };
    expect(profile).toMatchObject({ url: `https://${d.hostname}`, mcp: `https://${d.hostname}/mcp` });
    const mcp = await domainCall(d.at("/mcp"), { method: "POST", headers: { ...MCP, origin: `https://${d.hostname}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect(mcp.status).toBe(200);
    const text = await mcp.text();
    expect(text).toContain("get_profile");
    expect(text).not.toContain("claim_handle");
  });

  it("has its own robots.txt and a sitemap with just the page", async () => {
    const d = await pageWithDomain();
    const robots = await (await domainCall(d.at("/robots.txt"))).text();
    expect(robots).toBe(`User-agent: *\nAllow: /\nSitemap: https://${d.hostname}/sitemap.xml\n`);
    const sitemap = await (await domainCall(d.at("/sitemap.xml"))).text();
    expect(sitemap.match(/<loc>/g)).toHaveLength(1);
    expect(sitemap).toContain(`<loc>https://${d.hostname}/</loc>`);
  });

  it("goes to https, and counts QR scans on the main host's code", async () => {
    const d = await pageWithDomain();
    const plain = await domainCall(`http://${d.hostname}/`);
    expect(plain.status).toBe(301);
    expect(plain.headers.get("location")).toBe(`https://${d.hostname}/`);
    const qr = await domainCall(d.at("/qr.svg"));
    expect(qr.status).toBe(200);
    expect(await qr.text()).toBe(qrSvg(`${SITE}/${d.handle}?src=qr`));
  });

  it("a pending domain shows \"almost ready\", never the page", async () => {
    const d = await pageWithDomain("pending", "soon");
    const res = await domainCall(d.at("/"), { headers: browser });
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("This address is almost ready");
    expect(html).not.toContain("Maya Lin");
    expect(html).not.toContain(d.handle);
  });

  it("serves a www. domain itself, never sending it to the bare domain", async () => {
    const d = await pageWithDomain("live", "www");
    const res = await domainCall(d.at("/"), { headers: browser });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Maya Lin");
  });

  it("opens a private page on its domain with the passcode, remembered for the domain", async () => {
    const d = await pageWithDomain();
    await svc.updateSettings(db(), d.page.id, { passcode: "sunflower" });
    const locked = await (await domainCall(d.at("/"), { headers: browser })).text();
    expect(locked).toContain("This page is private");
    expect(locked).not.toContain("shop.example.com");
    const post = (code: string) =>
      domainCall(d.at("/unlock-page"), { method: "POST", headers: { ...browser, origin: `https://${d.hostname}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code }).toString() });
    expect((await post("tulip")).headers.get("location")).toBe("/?wrong=1");
    const right = await post("sunflower");
    expect(right.status).toBe(303);
    expect(right.headers.get("location")).toBe("/");
    const set = right.headers.get("set-cookie")!;
    expect(set).toContain("Path=/;");
    const open = await (await domainCall(d.at("/"), { headers: { ...browser, cookie: set.split(";")[0]! } })).text();
    expect(open).toContain("shop.example.com");
  });
});

describe("the main host when a page has its own domain", () => {
  it("still serves the page at /<handle>, with the domain as its address, and leaves it out of the page sitemap", async () => {
    const d = await pageWithDomain();
    const res = await domainCall(`/${d.handle}`, { headers: browser });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`<link rel="canonical" href="https://${d.hostname}/"/>`);
    const sitemap = await (await domainCall("/pages_sitemap.xml")).text();
    expect(sitemap).not.toContain(`/${d.handle}<`);
    expect((await (await domainCall("/llms.txt")).text())).toContain("A page can also have its own domain");
    expect((await (await call("/llms.txt")).text())).not.toContain("its own domain");
  });

  it("passes photos on, and answers every other host with a plain not-found: never the app, sign-in or the OAuth provider", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("photo"));
    const photo = await domainCall("https://media.example.com/avatars/x.webp", { env: { MEDIA_URL: "https://media.example.com" } });
    expect(await photo.text()).toBe("photo");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(new URL((spy.mock.calls[0]![0] as Request).url).host).toBe("media.example.com");
    spy.mockRestore();
    // A CNAME target nobody's domain uses, a hostname no page holds, any other host routed here.
    for (const host of ["abc.domains.example.com", `${uniqueHandle("orphan")}.example.net`]) {
      for (const [method, path] of [["GET", "/"], ["GET", "/edit"], ["GET", "/login"], ["GET", "/api/me"], ["POST", "/api/auth/request"], ["GET", "/.well-known/oauth-authorization-server"], ["POST", "/oauth/register"], ["POST", "/mcp"], ["GET", "/maya"]] as const) {
        const res = await domainCall(`https://${host}${path}`, { method, headers: { ...browser, "content-type": "application/json", origin: `https://${host}` }, body: method === "POST" ? JSON.stringify({ email: "victim@example.com" }) : undefined });
        expect(res.status, `${method} ${host}${path}`).toBe(404);
        const text = await res.text();
        expect(text, `${method} ${host}${path}`).toContain("Page not found");
        expect(text).not.toContain("devLink");
        expect(res.headers.get("set-cookie")).toBeNull();
      }
    }
  });
});

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/worker/app";
import * as svc from "../../src/worker/services/pages";
import { call, db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

/**
 * The core on its own (src/worker/index.ts: createWorker with no site options), as the open-source repo runs it: a
 * plain home page, people's pages and both MCP servers, and none of the hosted site's marketing.
 */

const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" };
const MCP = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const MARKETING = ["/features", "/pricing", "/compare", "/guides", "/changelog", "/terms", "/privacy", "/guidelines", "/for/", "is a product of", "Get started free"];

async function rpc(path: string, method: string) {
  const res = await call(path, { method: "POST", headers: MCP, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } : {} }) });
  expect(res.status, `${path} ${method}`).toBe(200);
  const text = await res.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
  return JSON.parse(json) as { result: { tools?: { name: string }[]; serverInfo?: { name: string } } };
}

describe("the core with no site options", () => {
  it("serves a plain home page that links to sign-in and the editor, and nothing from the marketing site", async () => {
    const res = await call("/", { headers: browser });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1 class=\"display\">One page for everything you share</h1>");
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/edit"');
    expect(html).toContain('action="/login"');
    expect(html).toContain(`<code>${ORIGIN}/mcp</code>`);
    expect(html).toContain('href="/llms.txt"');
    for (const word of MARKETING) expect(html, word).not.toContain(word);
  });

  it("has no marketing pages, and keeps their addresses for a site's own legal and help pages", async () => {
    for (const path of ["/features", "/pricing", "/changelog", "/terms", "/privacy", "/guidelines", "/guides", "/help", "/linktree-alternative"]) {
      const res = await call(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).toContain("<h1>Page not found</h1>");
    }
    // Other free names can be claimed, at this site's own address.
    expect(await (await call("/freename123")).text()).toContain("<h1>stomp.test/freename123 is available</h1>");
  });

  it("links to no page it doesn't have: no terms, privacy, guidelines, buyer terms or help unless a site gives them", async () => {
    const report = await (await call("/report")).text();
    expect(report).not.toContain("Community Guidelines</a>");
    expect(report).toContain("Tell us what breaks the rules and we&#39;ll look at it");
    expect(report).toContain('<a href="mailto:hello@example.com">hello@example.com</a>');
    expect(report).toContain('placeholder="stomp.test/handle"');
    expect(report).not.toMatch(/href="\/(terms|privacy|guidelines)"/);
    expect(await (await call("/api/config")).json()).toMatchObject({ host: "stomp.test", help: null, contact: "hello@example.com" });

    // A site's links show where the core would link them.
    const links = { terms: "/legal/terms", privacy: "/legal/privacy", guidelines: "/rules", help: "https://help.example.com/" };
    const site = createApp({ links });
    const withLinks = await (await site.request(`${ORIGIN}/report`, {}, env)).text();
    expect(withLinks).toContain('The full list is in our <a href="/rules">Community Guidelines</a>.');
    expect(withLinks).toContain('<a href="/legal/terms">Terms</a>');
    expect(withLinks).toContain('<a href="/legal/privacy">Privacy</a>');
    expect(await (await site.request(`${ORIGIN}/api/config`, {}, env)).json()).toMatchObject({ help: "https://help.example.com/" });
    // Without a contact address, the report form says nothing about emailing anyone.
    const noContact = await (await createApp().request(`${ORIGIN}/report`, {}, { ...env, CONTACT_EMAIL: "" })).text();
    expect(noContact).not.toContain("mailto:");
  });

  it("serves people's pages, without the hosted site's feeds", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("core"));
    await svc.addBlock(db(), page.id, { type: "link", title: "My shop", url: "https://shop.example.com/" }, "bottom");
    const res = await call(`/${page.handle}`, { headers: browser });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="https://shop.example.com/"');
    expect(html).toContain(`href="${ORIGIN}/${page.handle}/mcp"`);
    expect(html).not.toContain("changelog.xml");
    expect((await call(`/${page.handle}/llms.txt`)).status).toBe(200);
    expect((await call(`/${page.handle}/profile.json`)).status).toBe(200);
  });

  it("serves both MCP servers: a page's own, and the owner server's tool list before sign-in", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("mcp"));
    expect((await rpc(`/${page.handle}/mcp`, "initialize")).result.serverInfo?.name).toBeTruthy();
    expect((await rpc(`/${page.handle}/mcp`, "tools/list")).result.tools!.map((t) => t.name)).toEqual(expect.arrayContaining(["get_profile", "list_links", "find_link"]));
    expect((await rpc("/mcp", "initialize")).result.serverInfo?.name).toBeTruthy();
    expect((await rpc("/mcp", "tools/list")).result.tools!.map((t) => t.name)).toEqual(expect.arrayContaining(["get_my_page", "add_link"]));
    const card = (await (await call("/.well-known/mcp/server-card.json")).json()) as { tools: unknown[]; visitorServers: { tools: unknown[] } };
    expect(card.tools.length).toBeGreaterThan(10);
    expect(card.visitorServers.tools.length).toBeGreaterThan(2);
  });

  it("lists only its home page in sitemap.xml and llms.txt, with no pricing page or company line", async () => {
    const sitemap = await (await call("/sitemap.xml")).text();
    expect([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual([`${ORIGIN}/`]);
    expect(sitemap).not.toContain("<lastmod>");
    const llms = await (await call("/llms.txt")).text();
    expect(llms).toContain(`- URL: ${ORIGIN}/mcp`);
    expect(llms).toContain("## About stomp.to\n\n- [Home](" + ORIGIN + "/)\n\n## More");
    expect(llms).toContain("Stripe's processing fee is separate.\n");
    expect(llms).not.toContain("Pricing:");
    expect(llms).not.toContain("is a product of");
    const robots = await (await call("/robots.txt")).text();
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
  });

  it("gives notices and forms the plain header and footer", async () => {
    const notice = await call("/s/confirm?t=nope");
    expect(notice.status).toBe(404);
    const html = await notice.text();
    expect(html).toContain('<a class="signin" href="/login">');
    expect(html).toContain('<a href="/report">Report a page</a>');
    expect(html).toContain('<a class="btn" href="/">');
    expect(html).not.toContain("See what stomp.to does");
    for (const word of MARKETING) expect(html, word).not.toContain(word);
    expect(await (await call("/report")).text()).toContain('<header class="site-header">');
  });
});

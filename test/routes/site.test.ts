import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { reports } from "../../src/worker/db/schema";
import * as svc from "../../src/worker/services/pages";
import { listMessages, listSubscribers, subscribe } from "../../src/worker/services/visitors";
import { call, makeUser, ORIGIN, signIn, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);
const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", "sec-fetch-site": "same-origin" };
const form = (fields: Record<string, string>, headers: Record<string, string> = browser) => ({
  method: "POST",
  headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

async function pageWithLink() {
  const p = await svc.createPage(db(), await makeUser(), uniqueHandle("site"));
  return svc.addBlock(db(), p.id, { type: "link", title: "Shop", url: "https://shop.example/" }, "top");
}

describe("site pages", () => {
  it("keeps empty profiles out of search results", async () => {
    const empty = await svc.createPage(db(), await makeUser(), uniqueHandle("bare"));
    const html = await (await call(`/${empty.handle}`, { headers: browser })).text();
    expect(html).toContain('<meta name="robots" content="noindex, follow"/>');
  });

  it("describes itself to AI: /llms.txt and the MCP server card with real tool lists", async () => {
    const llms = await (await call("/llms.txt")).text();
    expect(llms).toContain(`${ORIGIN}/mcp`);
    expect(llms).toContain("send_message");
    const card = (await (await call("/.well-known/mcp/server-card.json")).json()) as {
      name: string;
      icons: { src: string; mimeType: string; sizes: string[] }[];
      remotes: { url: string }[];
      tools: { name: string }[];
      visitorServers: { urlTemplate: string; tools: { name: string }[] };
    };
    expect(card.name).toBe("test.stomp/editor");
    expect(card.icons).toContainEqual({ src: `${ORIGIN}/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] });
    expect(card.remotes[0]!.url).toBe(`${ORIGIN}/mcp`);
    expect(card.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["get_my_page", "add_link", "list_subscribers", "list_messages"]));
    expect(card.visitorServers.urlTemplate).toBe(`${ORIGIN}/{handle}/mcp`);
    expect(card.visitorServers.tools.map((t) => t.name).sort()).toEqual(["find_link", "get_profile", "list_links", "send_message", "subscribe"]);
    expect((await call("/.well-known/mcp.json")).status).toBe(301);
  });
});

describe("profile page visitor features", () => {
  it("shows the sign-up box, message link and report link, and hides the first two when off", async () => {
    const page = await pageWithLink();
    let html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain(`action="${ORIGIN}/${page.handle}/subscribe"`);
    expect(html).toContain(`href="/${page.handle}/message"`);
    expect(html).toContain(`href="/report?handle=${page.handle}"`);
    await svc.setShowBadge(db(), page.id, false);
    await (await import("../../src/worker/services/visitors")).setVisitorSettings(db(), page.id, { allowSubscribe: false, allowMessages: false });
    html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).not.toContain("/subscribe");
    expect(html).not.toContain(`/${page.handle}/message`);
    expect(html).toContain("/report?handle=");
  });

  it("subscribes from the page form, ignoring bots and other sites", async () => {
    const page = await pageWithLink();
    const res = await call(`/${page.handle}/subscribe`, form({ email: "fan@example.com", website: "" }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Check your inbox");
    await call(`/${page.handle}/subscribe`, form({ email: "bot@example.com", website: "http://spam" }));
    expect((await call(`/${page.handle}/subscribe`, form({ email: "x@example.com" }, { "sec-fetch-site": "cross-site" }))).status).toBe(403);
    expect((await listSubscribers(db(), page.id)).map((s) => s.email)).toEqual(["fan@example.com"]);
  });

  it("sends a message from the form, and keeps what was typed when something is wrong", async () => {
    const page = await pageWithLink();
    expect(await (await call(`/${page.handle}/message`)).text()).toContain("Send message");
    const bad = await call(`/${page.handle}/message`, form({ fromName: "Sam", fromEmail: "nope", message: "Keep this text" }));
    expect(bad.status).toBe(400);
    const html = await bad.text();
    expect(html).toContain("Keep this text");
    expect(html).toContain('role="alert"');
    const ok = await call(`/${page.handle}/message`, form({ fromName: "Sam", fromEmail: "sam@example.com", message: "Hello!" }));
    expect(ok.status).toBe(200);
    expect(await listMessages(db(), page.id)).toMatchObject([{ fromName: "Sam", via: "web" }]);
  });

  it("confirms a subscription only on POST, so link scanners can't", async () => {
    const page = await pageWithLink();
    const { devLink } = await subscribe(env, page, "scan@example.com", "web", ORIGIN);
    const token = new URL(devLink!).searchParams.get("t")!;
    const view = await call(`/s/confirm?t=${token}`);
    expect(await view.text()).toContain("Confirm subscription");
    expect((await listSubscribers(db(), page.id))[0]!.status).toBe("pending");
    const done = await call("/s/confirm", form({ t: token }));
    expect(await done.text()).toContain("You&#39;re subscribed");
    expect((await listSubscribers(db(), page.id))[0]!.status).toBe("confirmed");
    expect((await call("/s/confirm?t=bogus")).status).toBe(404);
    await call("/s/remove", form({ t: token }));
    expect(await listSubscribers(db(), page.id)).toEqual([]);
  });
});

describe("report a page", () => {
  it("shows the form prefilled and stores the report", async () => {
    expect(await (await call("/report?handle=someone")).text()).toContain('value="someone"');
    const res = await call("/report", form({ handle: "https://stomp.to/BadActor", reason: "Impersonation", details: "Pretends to be me", contact: "" }));
    expect(res.status).toBe(200);
    const rows = await db().select().from(reports);
    expect(rows.some((r) => r.handle === "badactor" && r.reason === "Impersonation")).toBe(true);
    expect((await call("/report", form({ reason: "Because" }))).status).toBe(400);
  });
});

describe("visitor and AI editor API", () => {
  it("toggles visitor features, counts subscribers and exports CSV", async () => {
    const cookie = await signIn();
    const created = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("api") } });
    const page = (await created.json()) as svc.PageView;
    expect(page.allowSubscribe).toBe(true);
    const off = await call("/api/page/visitors", { method: "PUT", cookie, json: { allowMessages: false } });
    expect(((await off.json()) as svc.PageView).allowMessages).toBe(false);
    const { devLink } = await subscribe(env, page, "csv@example.com", "web", ORIGIN);
    await call("/s/confirm", form({ t: new URL(devLink!).searchParams.get("t")! }));
    const visitors = (await (await call("/api/page/visitors", { cookie })).json()) as { subscribers: { confirmed: number } };
    expect(visitors.subscribers.confirmed).toBe(1);
    const csv = await call("/api/page/subscribers.csv", { cookie });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(await csv.text()).toContain("csv@example.com");
  });

  it("validates AI drafts and stores the Monday email choice", async () => {
    const cookie = await signIn();
    await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("ai") } });
    expect((await call("/api/page/ai/draft", { method: "POST", cookie, json: { description: "hi" } })).status).toBe(400);
    expect((await call("/api/page/summary", { cookie }).then((r) => r.json())) as unknown).toEqual({ summary: null });
    const res = await call("/api/account/digest", { method: "PUT", cookie, json: { on: false } });
    expect(await res.json()).toEqual({ digest: false });
    const me = (await (await call("/api/me", { cookie })).json()) as { user: { digest: boolean } };
    expect(me.user.digest).toBe(false);
  });
});

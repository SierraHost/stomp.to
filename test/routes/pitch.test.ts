import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { version } from "../../package.json";
import { createApp } from "../../src/worker/app";
import { users } from "../../src/worker/db/schema";
import type { SiteOptions } from "../../src/worker/options";
import { createPage } from "../../src/worker/services/pages";
import { runStartEmails } from "../../src/worker/services/startEmails";
import { call, db, makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

/**
 * Where the core describes the site rather than a page (options.ts SitePitch), its own words promise nothing about price
 * and name no other service, so they hold on any deployment. A site's pitch replaces them, one place at a time.
 */

const PITCH: SiteOptions["pitch"] = {
  serverCard: "Pages for bakers.",
  llmsIntro: (selling) => `Pages for bakers${selling ? ", with a shop" : ""}`,
  price: "Pages cost nothing",
  signInNote: "Bakers welcome.",
  claimNote: "Bake it yours.",
  imageAlt: "A loaf on a phone.",
  designEmail: { subject: "Dress your page", paragraphs: ["Pick a crust."] },
};

/** Words that make a promise about price or compare the site with another one. */
const PROMISES = /every feature (is )?free|free forever|free link-in-bio|grab it free|like linktree|other link-in-bio/i;

const MCP = { "content-type": "application/json", accept: "application/json, text/event-stream" };
async function serverInfo(path: string) {
  const res = await call(path, { method: "POST", headers: MCP, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) });
  const text = await res.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
  return (JSON.parse(json) as { result: { serverInfo: { version: string } } }).result.serverInfo;
}

/** The getting-started email someone gets 15 days after signing up (the one about themes), with a site's options. */
async function designEmail(site: Pick<SiteOptions, "links" | "pitch">) {
  const now = Date.now();
  const email = `pitch-${crypto.randomUUID()}@example.com`;
  const userId = await makeUser(email);
  await db().update(users).set({ createdAt: now - 15.1 * 86_400_000 }).where(eq(users.id, userId));
  const { sent, mailer } = fakeMailer();
  await runStartEmails(liveEnv(mailer, { MAILING_ADDRESS: "Example Co, 1 Test St" }), now, ORIGIN, site);
  return sent.find((m) => m.to === email)!;
}

describe("how the core describes the site", () => {
  it("makes no promise about price and names no other service, wherever it speaks for the site", async () => {
    const card = (await (await call("/.well-known/mcp/server-card.json")).json()) as { description: string };
    expect(card.description).toBe("Link-in-bio pages built for AI. Manage your page from your AI, and let visitors' AI read it.");
    expect(await (await call("/llms.txt")).text()).not.toMatch(PROMISES);
    expect(await (await call("/api/config")).json()).toMatchObject({ signInNote: null });
    const claim = await (await call("/freename4567")).text();
    expect(claim).toContain("<p>Your link in bio, built for AI.</p>");
    const home = await (await call("/")).text();
    expect(home).toContain('<meta property="og:image:alt" content="Your link in bio, built for AI. Edit it from your AI, and any AI can read it."/>');
    for (const html of [claim, home]) expect(html).not.toMatch(PROMISES);
    const mail = await designEmail({});
    expect(mail.subject).toBe("Make your page look like you");
    expect(mail.text).not.toMatch(PROMISES);
    expect(decodeURIComponent(mail.text!)).toContain("/edit/design?from=start-5");
  });

  it("says what the site's pitch says instead, in each of those places", async () => {
    const app = createApp({ pitch: PITCH });
    const get = (path: string) => app.request(`${ORIGIN}${path}`, {}, env);
    expect(((await (await get("/.well-known/mcp/server-card.json")).json()) as { description: string }).description).toBe("Pages for bakers.");
    const llms = await (await get("/llms.txt")).text();
    expect(llms).toContain("> Pages for bakers, with a shop. Owners manage their page");
    expect(llms).toContain("\n- Pages cost nothing; stomp.to keeps 4% of each sale, or nothing with Pro at $15 a month. Stripe's processing fee is separate.");
    expect(await (await get("/api/config")).json()).toMatchObject({ signInNote: "Bakers welcome." });
    expect(await (await get("/freename4567")).text()).toContain("<p>Bake it yours.</p>");
    expect(await (await get("/")).text()).toContain('<meta property="og:image:alt" content="A loaf on a phone."/>');
    const mail = await designEmail({ pitch: PITCH });
    expect(mail.subject).toBe("Dress your page");
    expect(mail.text).toContain("Pick a crust.");
    expect(mail.text).toContain("Pick a theme: ");
  });

  it("reports the app's version from both MCP servers and the server card, unless the site gives the card its own", async () => {
    expect((await serverInfo("/mcp")).version).toBe(version);
    const page = await createPage(db(), await makeUser(), uniqueHandle("ver"));
    expect((await serverInfo(`/${page.handle}/mcp`)).version).toBe(version);
    const card = (await (await call("/.well-known/mcp/server-card.json")).json()) as { version: string };
    expect(card.version).toBe(version);
    const listed = createApp({ discovery: { version: "9.8.7" } });
    const listedCard = (await (await listed.request(`${ORIGIN}/.well-known/mcp/server-card.json`, {}, env)).json()) as { version: string };
    expect(listedCard.version).toBe("9.8.7");
  });
});

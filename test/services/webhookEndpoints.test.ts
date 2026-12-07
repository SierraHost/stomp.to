import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { webhookEndpoints } from "../../src/worker/db/schema";
import type { Env } from "../../src/worker/env";
import { ServiceError } from "../../src/worker/errors";
import { setPublicOrigin } from "../../src/worker/origin";
import { createPage } from "../../src/worker/services/pages";
import { MALICIOUS_LINK } from "../../src/worker/services/safety";
import { open } from "../../src/worker/services/sealed";
import { type Actor, addEndpoint, listEndpoints, removeEndpoint, updateEndpoint, webhooksReady } from "../../src/worker/services/webhooks";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

beforeEach(() => setPublicOrigin(env, ORIGIN));

const owner = async (): Promise<Actor> => {
  const userId = await makeUser();
  return { pageId: (await createPage(db(), userId, uniqueHandle("hook"))).id, userId, role: "owner" };
};
const givePro = (pageId: string) =>
  env.DB.prepare("INSERT OR REPLACE INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_hook', 'sub_hook', 'active', ?)").bind(pageId, Date.now() + 86_400_000).run();
const endsPro = (pageId: string) => env.DB.prepare("DELETE FROM pro_plans WHERE page_id = ?").bind(pageId).run();
const input = (n: number | string = 1, events = ["message.received"]) => ({ url: `https://hooks.example.com/${n}`, events });
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return { code: e.code, message: e.message };
    throw e;
  }
  return null;
};

describe("webhook endpoints", () => {
  it("adds an endpoint and returns its secret once", async () => {
    const actor = await owner();
    const { endpoint, signingSecret } = await addEndpoint(env, actor, input(1, ["message.received", "order.paid"]));
    expect(signingSecret).toMatch(/^stomp_whsec_[0-9a-f]{48}$/);
    expect(endpoint).toMatchObject({ url: "https://hooks.example.com/1", events: ["message.received", "order.paid"], format: 1, pausedAt: null, failures: 0 });
    const listed = await listEndpoints(env, actor);
    expect(listed).toEqual([endpoint]);
    expect(JSON.stringify(listed)).not.toContain(signingSecret);
    const row = (await db().select().from(webhookEndpoints).where(eq(webhookEndpoints.id, endpoint.id)).get())!;
    expect(row.secretEnc).not.toContain(signingSecret);
    expect(await open(env, row.secretEnc)).toEqual({ secret: signingSecret });
    expect(row).toMatchObject({ format: 1, createdBy: actor.userId });
  });

  it("is for owners and admins", async () => {
    const actor = await owner();
    const { endpoint } = await addEndpoint(env, actor, input());
    const editor: Actor = { ...actor, userId: await makeUser(), role: "editor" };
    const refused = { code: "unauthorized", message: "Only the page's owner or an admin can manage webhooks." };
    expect(await failure(listEndpoints(env, editor))).toEqual(refused);
    expect(await failure(addEndpoint(env, editor, input(2)))).toEqual(refused);
    expect(await failure(updateEndpoint(env, editor, endpoint.id, { paused: false }))).toEqual(refused);
    expect(await failure(removeEndpoint(env, editor, endpoint.id))).toEqual(refused);
    const admin: Actor = { ...actor, userId: await makeUser(), role: "admin" };
    expect((await addEndpoint(env, admin, input(3))).endpoint.url).toBe("https://hooks.example.com/3");
  });

  it("counts endpoints against the page's plan", async () => {
    const limited = { ...env, PLAN_LIMITS: '{"free":{"webhookEndpoints":2},"pro":{"webhookEndpoints":3}}' } as Env;
    const [free, pro] = [await owner(), await owner()];
    await givePro(pro.pageId);
    for (const actor of [free, pro]) for (const n of [1, 2]) await addEndpoint(limited, actor, input(n));
    expect(await failure(addEndpoint(limited, free, input(3)))).toEqual({ code: "limit_reached", message: "A page can have up to 2 webhook endpoints. Pro allows 3." });
    expect((await addEndpoint(limited, pro, input(3))).endpoint.url).toBe("https://hooks.example.com/3");
    expect(await failure(addEndpoint(limited, pro, input(4)))).toMatchObject({ code: "limit_reached", message: "A page can have up to 3 webhook endpoints." });
  });

  it("keeps endpoints over a lowered limit", async () => {
    const limited = { ...env, PLAN_LIMITS: '{"free":{"webhookEndpoints":2},"pro":{"webhookEndpoints":3}}' } as Env;
    const actor = await owner();
    await givePro(actor.pageId);
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push((await addEndpoint(limited, actor, input(n))).endpoint.id);
    await endsPro(actor.pageId);
    expect(await listEndpoints(limited, actor)).toHaveLength(3);
    expect((await updateEndpoint(limited, actor, ids[0]!, { events: ["page.changed"] })).events).toEqual(["page.changed"]);
    await removeEndpoint(limited, actor, ids[1]!);
    expect(await listEndpoints(limited, actor)).toHaveLength(2);
    expect(await failure(addEndpoint(limited, actor, input(4)))).toMatchObject({ code: "limit_reached" });
  });

  it("refuses the site's own address, unsafe links and repeats", async () => {
    const actor = await owner();
    expect(await failure(addEndpoint(env, actor, { url: "https://stomp.test/hook", events: ["order.paid"] }))).toEqual({ code: "invalid_input", message: "Use an address outside stomp.test." });
    expect(await failure(addEndpoint(env, actor, { url: "https://x.malware.test/hook", events: ["order.paid"] }))).toEqual({ code: "content_blocked", message: MALICIOUS_LINK });
    await addEndpoint(env, actor, input("same"));
    expect(await failure(addEndpoint(env, actor, input("same", ["order.paid"])))).toEqual({ code: "invalid_input", message: "That address already gets this page's events." });
    // The same address, written another way.
    expect(await failure(addEndpoint(env, actor, { url: "https://HOOKS.example.com:443/same", events: ["order.paid"] }))).toMatchObject({ code: "invalid_input" });
    await expect(addEndpoint(env, actor, { url: "http://hooks.example.com/x", events: ["order.paid"] })).rejects.toThrow("Use an https:// address.");
  });

  it("refuses the site's other addresses: its SITE_URL with or without www., and its MEDIA_URL, not other workers.dev receivers", async () => {
    const site = { ...env, SITE_URL: "https://links.example.com", MEDIA_URL: "https://media.example.com" } as Env;
    const actor = await owner();
    for (const [url, host] of [
      ["https://links.example.com/hook", "links.example.com"],
      ["https://www.links.example.com/hook", "www.links.example.com"],
      ["https://media.example.com/hook", "media.example.com"],
      ["https://stomp.test./hook", "stomp.test"],
    ]) {
      expect(await failure(addEndpoint(site, actor, { url, events: ["order.paid"] })), url).toEqual({ code: "invalid_input", message: `Use an address outside ${host}.` });
    }
    expect(await failure(addEndpoint(site, actor, { url: "https://my-app.someone.workers.dev/hook", events: ["order.paid"] }))).toBeNull();
  });

  it("says who added each endpoint, and keeps one whose adder left", async () => {
    const actor = await owner();
    const ownerEmail = (await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(actor.userId).first<{ email: string }>())!.email;
    const adminEmail = `${uniqueHandle("adm")}@example.com`;
    const admin: Actor = { ...actor, userId: await makeUser(adminEmail), role: "admin" };
    await env.DB.prepare("INSERT INTO page_members (page_id, user_id, role, added_by, added_at) VALUES (?, ?, 'admin', ?, ?)").bind(actor.pageId, admin.userId, actor.userId, Date.now()).run();
    expect((await addEndpoint(env, actor, input("o"))).endpoint.addedBy).toBe(ownerEmail);
    expect((await addEndpoint(env, admin, input("a"))).endpoint.addedBy).toBe(adminEmail);
    await env.DB.prepare("DELETE FROM page_members WHERE page_id = ? AND user_id = ?").bind(actor.pageId, admin.userId).run();
    expect((await listEndpoints(env, actor)).map((e) => [e.url, e.addedBy])).toEqual([
      ["https://hooks.example.com/o", ownerEmail],
      ["https://hooks.example.com/a", "a former admin"],
    ]);
  });

  it("turns a paused endpoint back on", async () => {
    const actor = await owner();
    const { endpoint } = await addEndpoint(env, actor, input());
    await db().update(webhookEndpoints).set({ pausedAt: Date.now(), failures: 50 }).where(eq(webhookEndpoints.id, endpoint.id));
    expect(await updateEndpoint(env, actor, endpoint.id, { paused: false })).toMatchObject({ pausedAt: null, failures: 0 });
  });

  it("doesn't reach another page's endpoints", async () => {
    const [mine, theirs] = [await owner(), await owner()];
    const { endpoint } = await addEndpoint(env, theirs, input());
    const missing = { code: "not_found", message: "That webhook doesn't exist." };
    expect(await failure(updateEndpoint(env, mine, endpoint.id, { paused: false }))).toEqual(missing);
    expect(await failure(removeEndpoint(env, mine, endpoint.id))).toEqual(missing);
    expect(await listEndpoints(env, mine)).toEqual([]);
  });

  it("is almost ready without the key", async () => {
    const noKey = { ...env, INTEGRATIONS_KEY: undefined } as Env;
    const actor = await owner();
    expect(await webhooksReady(noKey)).toBe(false);
    expect(await listEndpoints(noKey, actor)).toEqual([]);
    expect(await failure(addEndpoint(noKey, actor, input()))).toEqual({ code: "not_ready", message: "Webhooks are almost ready. Try again in a little while." });
    expect(await webhooksReady(env)).toBe(true);
  });
});

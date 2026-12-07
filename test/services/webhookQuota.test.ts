import { createScheduledController, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb, newId } from "../../src/worker/db/client";
import { connectionJobs, sessions, webhookDeliveries } from "../../src/worker/db/schema";
import type { Env } from "../../src/worker/env";
import worker from "../../src/worker/index";
import { setPublicOrigin } from "../../src/worker/origin";
import { addConnection, runDueJobs, setConnectionFetcher } from "../../src/worker/services/connections";
import { createPage } from "../../src/worker/services/pages";
import { today } from "../../src/worker/services/usage";
import { type Actor, addEndpoint, drainDeliveries, emitEvent, pruneDeliveries, runDueDeliveries, sendTest, setWebhookFetcher } from "../../src/worker/services/webhooks";
import { noWebhookNetwork, receiver } from "../fixtures/webhooks";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

beforeEach(() => setPublicOrigin(env, ORIGIN));
afterEach(() => {
  setWebhookFetcher(noWebhookNetwork);
  setConnectionFetcher(async () => new Response("no network in tests", { status: 503 }));
});

const DAY = 86_400_000;
const nextMidnight = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};
const limited = (perDay: number, extra: Partial<Env> = {}) => ({ ...env, PLAN_LIMITS: `{"free":{"webhookDeliveriesPerDay":${perDay}}}`, ...extra }) as Env;
const message = (n: number) => ({ message: { id: `msg${n}`, fromName: "Sam", fromEmail: "sam@example.com", body: `Message ${n}`, via: "web" as const, createdAt: new Date().toISOString() } });

async function setup(events = ["message.received"]) {
  const email = `${newId()}@example.com`;
  const userId = await makeUser(email);
  const page = await createPage(db(), userId, uniqueHandle("quota"));
  const actor: Actor = { pageId: page.id, userId, role: "owner" };
  const { endpoint } = await addEndpoint(env, actor, { url: `https://hooks.example.com/${page.handle}`, events });
  return { actor, page, endpoint, email };
}
const rows = (endpointId: string) => db().select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, endpointId)).orderBy(webhookDeliveries.createdAt).all();

describe("the day's webhook deliveries", () => {
  it("holds deliveries past the day's limit and sends them after midnight, oldest first", async () => {
    const { actor, endpoint, email, page } = await setup();
    const { mailer, sent } = fakeMailer();
    const live = liveEnv(mailer, { PLAN_LIMITS: '{"free":{"webhookDeliveriesPerDay":2}}' });
    const r = receiver();
    for (const n of [1, 2, 3, 4]) {
      await emitEvent(live, actor.pageId, "message.received", message(n));
      // A millisecond apart, so they're in a clear order.
      await new Promise((ok) => setTimeout(ok, 2));
    }
    expect(r.calls.map((c) => c.json.data.message.id)).toEqual(["msg1", "msg2"]);
    const held = (await rows(endpoint.id)).filter((x) => x.status === "held");
    expect(held).toHaveLength(2);
    for (const h of held) expect(h).toMatchObject({ nextAt: nextMidnight(), attempts: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: email, subject: `stomp.test/${page.handle}'s webhooks are over today's limit` });
    expect(sent[0]!.text).toContain(`stomp.test/${page.handle} has sent its 2 webhook deliveries for today.`);
    // Pro keeps the default 500, and the test deployment sells Pro.
    expect(sent[0]!.text).toContain("isn't sent. Pro allows 500.");

    await emitEvent(live, actor.pageId, "message.received", message(5));
    expect((await rows(endpoint.id)).filter((x) => x.status === "held")).toHaveLength(3);
    expect(sent).toHaveLength(1);

    // Midnight: the count starts again.
    await env.DB.prepare("DELETE FROM usage_counters WHERE key = ? AND day = ?").bind(`hook:page:${actor.pageId}`, today()).run();
    await db().update(webhookDeliveries).set({ nextAt: Date.now() - 1 }).where(eq(webhookDeliveries.endpointId, endpoint.id));
    expect(await runDueDeliveries(live)).toMatchObject({ sent: 2, held: 1 });
    expect(r.calls.map((c) => c.json.data.message.id)).toEqual(["msg1", "msg2", "msg3", "msg4"]);
    expect((await rows(endpoint.id)).find((x) => x.status === "held")?.payloadJson).toContain("msg5");
    expect(sent).toHaveLength(1);
  });

  it("drops a delivery that waited 7 days", async () => {
    const { actor, endpoint } = await setup();
    const id = newId();
    await db().insert(webhookDeliveries).values({ id, endpointId: endpoint.id, pageId: actor.pageId, eventId: "evt_old", event: "message.received", payloadJson: "{}", status: "held", nextAt: Date.now() - 1, createdAt: Date.now() - 7 * DAY - 1 });
    const r = receiver();
    expect((await runDueDeliveries(env)).expired).toBeGreaterThanOrEqual(1);
    expect(await db().select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).get()).toMatchObject({ status: "failed", error: "Not sent: over the daily limit for 7 days." });
    expect(r.calls.filter((c) => c.url === endpoint.url)).toHaveLength(0);
  });

  it("never meters newsletter connections", async () => {
    const none = limited(0);
    const { actor, endpoint } = await setup(["subscriber.confirmed"]);
    const hooks: string[] = [];
    setConnectionFetcher(async (_url, init) => {
      hooks.push(String(init?.body));
      return new Response("ok");
    });
    const { connection } = await addConnection(none, actor.pageId, { kind: "webhook", values: { url: "https://sheet.example.com/hook" } });
    await db().insert(connectionJobs).values({ id: newId(), connectionId: connection.id, pageId: actor.pageId, email: "fan@example.com", phone: null, attempts: 0, nextAt: Date.now() - 1, createdAt: Date.now() });
    await runDueJobs(none, ORIGIN, actor.pageId);
    expect(hooks.some((b) => b.includes('"subscriber.confirmed"') && b.includes("fan@example.com"))).toBe(true);
    const r = receiver();
    await emitEvent(none, actor.pageId, "subscriber.confirmed", { subscriber: { id: "s1", email: "fan@example.com", phone: null, confirmedAt: new Date().toISOString() } });
    expect(r.calls).toHaveLength(0);
    expect((await rows(endpoint.id))[0]).toMatchObject({ status: "held" });
  });

  it("refuses a test over the limit", async () => {
    const two = limited(2);
    const { actor, endpoint } = await setup();
    receiver();
    await sendTest(two, actor, endpoint.id);
    await sendTest(two, actor, endpoint.id);
    await expect(sendTest(two, actor, endpoint.id)).rejects.toMatchObject({ code: "rate_limited", message: "This page has sent its 2 webhook deliveries for today. More can go after midnight UTC." });
    expect(await rows(endpoint.id)).toHaveLength(2);
  });

  it("prunes the log", async () => {
    const { actor, endpoint } = await setup();
    const now = Date.now();
    const row = (i: number, status: "sent" | "held", createdAt: number) => ({ id: newId(), endpointId: endpoint.id, pageId: actor.pageId, eventId: `evt_${i}`, event: "message.received", payloadJson: "{}", status, nextAt: now + DAY, createdAt });
    const all = [...Array.from({ length: 105 }, (_, i) => row(i, "sent", now - (105 - i) * 1000)), row(200, "sent", now - 15 * DAY), row(300, "held", now - 200_000)];
    for (let i = 0; i < all.length; i += 5) await db().insert(webhookDeliveries).values(all.slice(i, i + 5));
    expect((await pruneDeliveries(env)).removed).toBeGreaterThanOrEqual(6);
    const left = await rows(endpoint.id);
    expect(left.filter((x) => x.status === "sent")).toHaveLength(100);
    expect(left.some((x) => x.eventId === "evt_200")).toBe(false);
    expect(left.some((x) => x.eventId === "evt_4")).toBe(false);
    expect(left.some((x) => x.eventId === "evt_5")).toBe(true);
    expect(left.some((x) => x.eventId === "evt_300")).toBe(true);
  });

  it("a cron run sends batch after batch, up to its share", async () => {
    const { actor, endpoint } = await setup();
    const now = Date.now();
    const rowsDue = Array.from({ length: 120 }, (_, i) => ({ id: newId(), endpointId: endpoint.id, pageId: actor.pageId, eventId: `evt_d${i}`, event: "message.received", payloadJson: "{}", status: "pending" as const, nextAt: now - 1000 + i, createdAt: now - 1000 + i }));
    for (let i = 0; i < rowsDue.length; i += 5) await db().insert(webhookDeliveries).values(rowsDue.slice(i, i + 5));
    const r = receiver();
    const mine = () => r.calls.filter((c) => c.url === endpoint.url).length;
    await drainDeliveries(env, { max: 70 });
    expect(mine()).toBe(70);
    await drainDeliveries(env);
    expect(mine()).toBe(120);
    expect((await rows(endpoint.id)).every((x) => x.status === "sent")).toBe(true);
  });

  it("the minute cron sends webhooks and nothing else", async () => {
    const { actor, endpoint } = await setup();
    await db().insert(webhookDeliveries).values({ id: newId(), endpointId: endpoint.id, pageId: actor.pageId, eventId: "evt_cron", event: "message.received", payloadJson: JSON.stringify({ id: "evt_cron" }), status: "pending", nextAt: Date.now() - 1, createdAt: Date.now() });
    const expired = `expired-${newId()}`;
    await getDb(env.DB).insert(sessions).values({ id: expired, userId: actor.userId, expiresAt: Date.now() - 3 * DAY });
    const r = receiver();
    await worker.scheduled!(createScheduledController({ cron: "* * * * *" }), env);
    expect(r.calls.filter((c) => c.url === endpoint.url)).toHaveLength(1);
    expect(await db().select().from(sessions).where(eq(sessions.id, expired)).get()).toBeDefined();
  });
});

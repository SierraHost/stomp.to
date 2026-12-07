import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/worker/db/client";
import { webhookDeliveries, webhookEndpoints } from "../../src/worker/db/schema";
import { setPublicOrigin } from "../../src/worker/origin";
import { createPage } from "../../src/worker/services/pages";
import {
  type Actor, addEndpoint, emitEvent, listDeliveries, runDueDeliveries, sendTest, setWebhookFetcher, signWebhook, updateEndpoint,
} from "../../src/worker/services/webhooks";
import { noWebhookNetwork, receiver } from "../fixtures/webhooks";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

beforeEach(() => setPublicOrigin(env, ORIGIN));
afterEach(() => setWebhookFetcher(noWebhookNetwork));

const MIN = 60_000;
const DAY = 86_400_000;
const message = { message: { id: "msg1", fromName: "Sam", fromEmail: "sam@example.com", body: "Hello there", via: "web" as const, createdAt: "2026-12-06T10:00:00.000Z" } };

async function setup(email = `${newId()}@example.com`) {
  const userId = await makeUser(email);
  const page = await createPage(db(), userId, uniqueHandle("send"));
  const actor: Actor = { pageId: page.id, userId, role: "owner" };
  const add = async (n: string | number, events: string[] = ["message.received"]) => addEndpoint(env, actor, { url: `https://hooks.example.com/${n}`, events });
  return { actor, page, add, email };
}
const rows = (endpointId: string) => db().select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, endpointId)).all();
const endpoint = async (id: string) => (await db().select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id)).get())!;
const due = (id: string, patch: Partial<typeof webhookDeliveries.$inferInsert> = {}) => db().update(webhookDeliveries).set({ nextAt: Date.now() - 1, ...patch }).where(eq(webhookDeliveries.id, id));

describe("sending webhooks", () => {
  it("signs the timestamp with the body", async () => {
    const { add, actor } = await setup();
    const { signingSecret } = await add(1);
    const r = receiver();
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(r.calls).toHaveLength(1);
    const call = r.calls[0]!;
    expect(await r.verify(call, signingSecret)).toBe(true);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const bodyOnly = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(call.body)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(call.headers.get("x-stomp-signature")).not.toBe(`sha256=${bodyOnly}`);
    expect(Math.abs(Number(call.headers.get("x-stomp-timestamp")) - Date.now() / 1000)).toBeLessThan(5);
    expect(call.headers.get("x-stomp-format")).toBe("1");
    expect(call.headers.get("content-type")).toBe("application/json");
    expect(call.headers.get("x-stomp-event")).toBe("message.received");
    expect(call.headers.get("x-stomp-event-id")).toBe(call.json.id);
    expect(await signWebhook(signingSecret, 1_700_000_000, "{}")).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it("sends an event to each endpoint that wants it, with one event id", async () => {
    const { add, actor, page } = await setup();
    const [a, b] = [await add("a"), await add("b")];
    await add("c", ["order.paid"]);
    const r = receiver();
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(r.calls.map((c) => c.url).sort()).toEqual(["https://hooks.example.com/a", "https://hooks.example.com/b"]);
    for (const c of r.calls) {
      expect(c.json).toEqual({ id: expect.stringMatching(/^evt_/), event: "message.received", createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), page: { id: page.id, handle: page.handle }, data: message });
    }
    expect(r.calls[0]!.json.id).toBe(r.calls[1]!.json.id);
    expect(r.calls[0]!.headers.get("x-stomp-delivery")).not.toBe(r.calls[1]!.headers.get("x-stomp-delivery"));
    expect((await rows(a.endpoint.id))[0]).toMatchObject({ status: "sent", statusCode: 200, attempts: 0 });
    expect((await endpoint(b.endpoint.id)).lastOkAt).toBeGreaterThan(Date.now() - MIN);
  });

  it("sends nothing for an event no endpoint wants, or without the key", async () => {
    const { add, actor } = await setup();
    await add(1, ["order.paid"]);
    const r = receiver();
    await emitEvent(env, actor.pageId, "message.received", message);
    await emitEvent({ ...env, INTEGRATIONS_KEY: undefined }, actor.pageId, "order.paid", message as never);
    expect(r.calls).toHaveLength(0);
  });

  it("retries with backoff, then gives up after 3 days", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    receiver(() => new Response("Server busy,\n try later", { status: 500 }));
    await emitEvent(env, actor.pageId, "message.received", message);
    let [row] = await rows(e.id);
    expect(row).toMatchObject({ attempts: 1, status: "pending", statusCode: 500, error: "Answered 500: Server busy, try later" });
    expect(Math.abs(row!.nextAt - (Date.now() + MIN))).toBeLessThan(5_000);
    expect(await endpoint(e.id)).toMatchObject({ failures: 1, lastError: "Answered 500: Server busy, try later" });

    await due(row!.id);
    expect(await runDueDeliveries(env)).toMatchObject({ failed: 1 });
    [row] = await rows(e.id);
    expect(row).toMatchObject({ attempts: 2, status: "pending" });
    expect(Math.abs(row!.nextAt - (Date.now() + 5 * MIN))).toBeLessThan(5_000);

    await due(row!.id, { firstTryAt: Date.now() - 3 * DAY - 1 });
    await runDueDeliveries(env);
    [row] = await rows(e.id);
    expect(row).toMatchObject({ attempts: 3, status: "failed", error: "Gave up after 3 days." });
  });

  it("doesn't follow redirects, and times out", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    receiver(() => new Response(null, { status: 301, headers: { location: "https://elsewhere.example.com/" } }));
    await emitEvent(env, actor.pageId, "message.received", message);
    expect((await rows(e.id))[0]).toMatchObject({ statusCode: 301, error: "Redirected (301). Use the final address." });

    let redirect: RequestRedirect | undefined;
    setWebhookFetcher(async (_url, init) => {
      redirect = init.redirect;
      expect(init.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException("t", "TimeoutError");
    });
    const { endpoint: slow } = await add(2);
    await db().delete(webhookEndpoints).where(eq(webhookEndpoints.id, e.id));
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(redirect).toBe("manual");
    expect((await rows(slow.id))[0]).toMatchObject({ statusCode: null, error: "Timed out after 10 seconds." });

    setWebhookFetcher(async () => {
      throw new TypeError("Network connection lost.");
    });
    await due((await rows(slow.id))[0]!.id);
    await runDueDeliveries(env);
    expect((await rows(slow.id))[0]).toMatchObject({ statusCode: null, error: "Couldn't reach it." });
  });

  it("sends a delivery once when two runs race", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    receiver(() => new Response("down", { status: 500 }));
    await emitEvent(env, actor.pageId, "message.received", message);
    await due((await rows(e.id))[0]!.id);
    const r = receiver();
    await Promise.all([runDueDeliveries(env), runDueDeliveries(env)]);
    expect(r.calls).toHaveLength(1);
  });

  it("pauses after 50 failures in a row and tells the owner", async () => {
    const { add, actor, email } = await setup();
    const { endpoint: e } = await add(1);
    // Two events waiting, with 49 failures behind them.
    receiver(() => new Response("down", { status: 500 }));
    await emitEvent(env, actor.pageId, "message.received", message);
    await emitEvent(env, actor.pageId, "message.received", message);
    for (const row of await rows(e.id)) await due(row.id);
    await db().update(webhookEndpoints).set({ failures: 49 }).where(eq(webhookEndpoints.id, e.id));
    const { mailer, sent } = fakeMailer();
    const r = receiver(() => new Response("still down", { status: 500 }));
    await runDueDeliveries(liveEnv(mailer));
    expect(r.calls).toHaveLength(1);
    expect((await endpoint(e.id)).pausedAt).toBeGreaterThan(0);
    const after = await rows(e.id);
    expect(after.filter((x) => x.error === "Not sent: the webhook was paused.")).toHaveLength(1);
    expect(after.every((x) => x.status === "failed")).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: email });
    expect(sent[0]!.subject).toContain("paused");
    expect(sent[0]!.text).toContain("hooks.example.com/1 failed 50 times in a row");
    expect(sent[0]!.text).toContain(`${ORIGIN}/edit/settings/webhooks`);

    const before = (await rows(e.id)).length;
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(await rows(e.id)).toHaveLength(before);

    await updateEndpoint(env, actor, e.id, { paused: false });
    const ok = receiver();
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(ok.calls).toHaveLength(1);
  });

  it("a success resets the failure count", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    await db().update(webhookEndpoints).set({ failures: 7, lastError: "Answered 500" }).where(eq(webhookEndpoints.id, e.id));
    receiver();
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(await endpoint(e.id)).toMatchObject({ failures: 0, lastError: null });
  });

  it("sends a test even when paused, once", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    const pausedAt = Date.now() - MIN;
    await db().update(webhookEndpoints).set({ pausedAt, failures: 50 }).where(eq(webhookEndpoints.id, e.id));
    const r = receiver(() => new Response("nope", { status: 500 }));
    const view = await sendTest(env, actor, e.id);
    expect(view).toMatchObject({ event: "webhook.test", status: "failed", statusCode: 500, attempts: 1 });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.json).toMatchObject({ event: "webhook.test", data: { message: "A test from Settings → Webhooks." } });
    expect(await endpoint(e.id)).toMatchObject({ failures: 50, pausedAt });
    await runDueDeliveries(env);
    expect(r.calls).toHaveLength(1);

    const ok = receiver();
    expect(await sendTest(env, actor, e.id)).toMatchObject({ status: "sent", statusCode: 200 });
    expect(ok.calls).toHaveLength(1);
  });

  it("keeps a log of the newest 100", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    const now = Date.now();
    const all = Array.from({ length: 105 }, (_, i) => ({
      id: newId(), endpointId: e.id, pageId: actor.pageId, eventId: `evt_${i}`, event: "message.received", payloadJson: "{}", status: "sent" as const, nextAt: now, createdAt: now - (105 - i) * 1000,
    }));
    // A few at a time: D1 takes up to 100 values in one statement.
    for (let i = 0; i < all.length; i += 5) await db().insert(webhookDeliveries).values(all.slice(i, i + 5));
    const log = await listDeliveries(env, actor, e.id);
    expect(log).toHaveLength(100);
    expect(log[0]!.eventId).toBe("evt_104");
    expect(log.map((d) => d.createdAt)).toEqual([...log.map((d) => d.createdAt)].sort((x, y) => y - x));
    expect(log[0]).not.toHaveProperty("payload");
    expect(log[0]).not.toHaveProperty("payloadJson");
  });
});

describe("an endpoint that's gone (410)", () => {
  const zapier = { clientId: "client-zap", clientName: "Zapier", grantId: "grant-zap" };

  it("removes an endpoint an app added, at its first 410, as REST hooks expect", async () => {
    const { actor } = await setup();
    const { endpoint: e } = await addEndpoint(env, actor, { url: "https://hooks.example.com/zap-off", events: ["message.received"] }, zapier);
    receiver(() => new Response("Gone", { status: 410 }));
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(await db().select().from(webhookEndpoints).where(eq(webhookEndpoints.id, e.id)).get()).toBeUndefined();
    expect(await rows(e.id)).toHaveLength(0);
  });

  it("treats a 410 from an endpoint someone added by hand as a failure, and keeps it", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add("by-hand");
    receiver(() => new Response("Gone", { status: 410 }));
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(await endpoint(e.id)).toMatchObject({ failures: 1, pausedAt: null });
    expect((await rows(e.id))[0]).toMatchObject({ status: "pending", statusCode: 410 });
  });

  it("keeps an app's endpoint that answers 404", async () => {
    const { actor } = await setup();
    const { endpoint: e } = await addEndpoint(env, actor, { url: "https://hooks.example.com/zap-404", events: ["message.received"] }, zapier);
    receiver(() => new Response("Not found", { status: 404 }));
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(await endpoint(e.id)).toMatchObject({ failures: 1 });
  });
});

describe("sending webhooks, the hard cases", () => {
  it("sends a delivery as it is when it's taken, not as the run first read it", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    const now = Date.now();
    const [first, second] = [newId(), newId()];
    await db().insert(webhookDeliveries).values([
      { id: first, endpointId: e.id, pageId: actor.pageId, eventId: "evt_a", event: "message.received", payloadJson: '{"n":1}', status: "pending", nextAt: now - 2, createdAt: now - 2 },
      { id: second, endpointId: e.id, pageId: actor.pageId, eventId: "evt_b", event: "message.received", payloadJson: '{"n":2}', status: "pending", nextAt: now - 1, createdAt: now - 1 },
    ]);
    const bodies: string[] = [];
    setWebhookFetcher(async (_url, init) => {
      bodies.push(String(init.body));
      // While the first is being sent, the second gains a change (as a page.changed event does).
      if (bodies.length === 1) await db().update(webhookDeliveries).set({ payloadJson: '{"n":2,"more":true}' }).where(eq(webhookDeliveries.id, second));
      return new Response("ok");
    });
    await runDueDeliveries(env);
    expect(bodies).toEqual(['{"n":1}', '{"n":2,"more":true}']);
  });

  it("fails, without stopping the queue, a delivery whose signing secret can't be read", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    await db().update(webhookEndpoints).set({ secretEnc: "not.sealed" }).where(eq(webhookEndpoints.id, e.id));
    const r = receiver();
    await emitEvent(env, actor.pageId, "message.received", message);
    expect(r.calls).toHaveLength(0);
    const [row] = await rows(e.id);
    expect(row).toMatchObject({ status: "pending", attempts: 1, error: "Couldn't read this webhook's signing secret. Remove it and add it again." });
    expect(row!.nextAt).toBeGreaterThan(Date.now());
    expect((await endpoint(e.id)).failures).toBe(1);
  });

  it("never throws, even when building an event's data fails", async () => {
    const { add, actor } = await setup();
    await add(1);
    const r = receiver();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(emitEvent(env, actor.pageId, "message.received", async () => { throw new Error("D1 is down"); })).resolves.toBeUndefined();
    expect(r.calls).toHaveLength(0);
    expect(String(error.mock.calls[0])).toContain("D1 is down");
    error.mockRestore();
  });

  it("keeps only the start of a large error page", async () => {
    const { add, actor } = await setup();
    const { endpoint: e } = await add(1);
    receiver(() => new Response("x".repeat(5_000_000), { status: 500 }));
    await emitEvent(env, actor.pageId, "message.received", message);
    const [row] = await rows(e.id);
    expect(row!.error).toMatch(/^Answered 500: x+$/);
    expect(row!.error!.length).toBeLessThanOrEqual(300);
  });
});

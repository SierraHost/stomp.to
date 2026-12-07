import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { webhookDeliveries } from "../../src/worker/db/schema";
import { isPageContentChange } from "../../src/worker/services/members";
import type { PageView } from "../../src/worker/services/pages";
import { addEndpoint, emitPageChange, runDueDeliveries, setWebhookFetcher } from "../../src/worker/services/webhooks";
import type { Env } from "../../src/worker/env";
import { createPage } from "../../src/worker/services/pages";
import { noWebhookNetwork, receiver } from "../fixtures/webhooks";
import { call, db, makeUser, signIn, uniqueHandle } from "../helpers";

afterEach(() => setWebhookFetcher(noWebhookNetwork));

/** An owner signed in to a new page with an endpoint for page.changed. */
async function editor() {
  const email = `${uniqueHandle("ed")}@example.com`;
  const cookie = await signIn(email);
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("chg") } })).json()) as PageView;
  const { me } = (await (await call("/api/page/people", { cookie })).json()) as { me: string };
  await addEndpoint(env, { pageId: page.id, userId: me, role: "owner" }, { url: `https://hooks.example.com/${page.handle}`, events: ["page.changed"] });
  return { cookie, page, email, userId: me };
}
const pageChanges = (pageId: string) => db().select().from(webhookDeliveries).where(and(eq(webhookDeliveries.pageId, pageId), eq(webhookDeliveries.event, "page.changed"))).all();
const activity = async (pageId: string) => (await env.DB.prepare("SELECT action FROM page_activity WHERE page_id = ?").bind(pageId).all<{ action: string }>()).results.map((r) => r.action);

describe("page.changed from the editor", () => {
  it("batches the editor's changes into one event a minute", async () => {
    const { cookie, page, email, userId } = await editor();
    const r = receiver();
    expect((await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "Hello" } })).status).toBe(200);
    await vi.waitFor(() => expect(r.calls).toHaveLength(1));
    expect(r.calls[0]!.json).toMatchObject({ event: "page.changed", page: { id: page.id }, data: { changes: [{ action: "added a block", by: { id: userId, email }, via: "editor" }] } });
    const sentAt = (await pageChanges(page.id))[0]!.firstTryAt!;

    expect((await call("/api/page/profile", { method: "PATCH", cookie, json: { bio: "Baker" } })).status).toBe(200);
    await vi.waitFor(async () => expect((await pageChanges(page.id)).filter((x) => x.status === "pending")).toHaveLength(1));
    expect((await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "Again" } })).status).toBe(200);
    await vi.waitFor(async () => {
      const [waiting] = (await pageChanges(page.id)).filter((x) => x.status === "pending");
      expect(JSON.parse(waiting!.payloadJson).data.changes).toHaveLength(2);
    });
    expect(r.calls).toHaveLength(1);
    const [waiting] = (await pageChanges(page.id)).filter((x) => x.status === "pending");
    expect(Math.abs(waiting!.nextAt - (sentAt + 60_000))).toBeLessThan(1_000);

    await db().update(webhookDeliveries).set({ nextAt: Date.now() - 1 }).where(eq(webhookDeliveries.id, waiting!.id));
    await runDueDeliveries(env);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]!.json.data.changes.map((c: { action: string }) => c.action)).toEqual(["edited the name or bio", "added a block"]);
  });

  it("contacts, people and webhooks aren't page changes", async () => {
    const { cookie, page } = await editor();
    const r = receiver();
    expect((await call("/api/page/contacts", { method: "POST", cookie, json: { name: "Pat Kim", email: "pat@example.com" } })).status).toBe(200);
    await vi.waitFor(async () => expect(await activity(page.id)).toContain("added a contact"));
    expect(await pageChanges(page.id)).toHaveLength(0);
    expect(r.calls).toHaveLength(0);
  });

  it("knows which editor requests change the page", () => {
    const cases: [string, string, boolean][] = [
      ["PATCH", "/api/page/profile", true],
      ["POST", "/api/page/blocks", true],
      ["PUT", "/api/page/blocks/order", true],
      ["PUT", "/api/page/theme", true],
      ["POST", "/api/page/avatar", true],
      ["PUT", "/api/page/visitors", true],
      ["POST", "/api/page/starter/card", true],
      ["POST", "/api/page/contacts", false],
      ["GET", "/api/page/blocks", false],
      ["POST", "/api/page/webhooks", false],
      ["POST", "/api/page/people", false],
      ["POST", "/api/page/connections", false],
      ["POST", "/api/page/store/discounts", false],
      ["POST", "/api/page/blockschain", false],
    ];
    for (const [method, path, yes] of cases) expect(isPageContentChange(method, path), `${method} ${path}`).toBe(yes);
  });
});

describe("gathering page changes", () => {
  /** A page with `n` endpoints for page.changed, and its first change already sent (so the next ones gather). */
  async function gathering(n: number, e: Env = env) {
    const userId = await makeUser();
    const page = await createPage(db(), userId, uniqueHandle("gth"));
    for (let i = 0; i < n; i++) await addEndpoint(env, { pageId: page.id, userId, role: "owner" }, { url: `https://hooks.example.com/${page.handle}/${i}`, events: ["page.changed"] });
    receiver();
    await emitPageChange(e, page.id, { action: "first", userId, via: "ai" });
    return { pageId: page.id, userId };
  }
  const waiting = async (pageId: string) => (await pageChanges(pageId)).filter((x) => x.lastTryAt === null);
  const actions = (row: { payloadJson: string }) => (JSON.parse(row.payloadJson) as { data: { changes: { action: string }[] } }).data.changes.map((c) => c.action);

  it("keeps every change made at the same moment", async () => {
    const { pageId, userId } = await gathering(1);
    await emitPageChange(env, pageId, { action: "second", userId, via: "ai" });
    await Promise.all(["a", "b", "c", "d"].map((action) => emitPageChange(env, pageId, { action, userId, via: "editor" })));
    const rows = await waiting(pageId);
    expect(rows).toHaveLength(1);
    expect(actions(rows[0]!).sort()).toEqual(["a", "b", "c", "d", "second"]);
  });

  it("keeps the newest 50", async () => {
    const { pageId, userId } = await gathering(1);
    for (let i = 0; i < 52; i++) await emitPageChange(env, pageId, { action: `change ${i}`, userId, via: "editor" });
    const [row] = await waiting(pageId);
    expect(actions(row!)).toHaveLength(50);
    expect(actions(row!)[0]).toBe("change 2");
    expect(actions(row!)[49]).toBe("change 51");
  });

  it("gives an endpoint whose delivery was just taken the change in a new event", async () => {
    const { pageId, userId } = await gathering(2);
    await emitPageChange(env, pageId, { action: "second", userId, via: "ai" });
    const [taken, left] = await waiting(pageId);
    await db().update(webhookDeliveries).set({ lastTryAt: Date.now() }).where(eq(webhookDeliveries.id, taken!.id));
    await emitPageChange(env, pageId, { action: "third", userId, via: "ai" });
    const after = await waiting(pageId);
    expect(after.find((x) => x.id === left!.id) && actions(after.find((x) => x.id === left!.id)!)).toEqual(["second", "third"]);
    const fresh = after.filter((x) => x.id !== left!.id);
    expect(fresh.map((x) => [x.endpointId, actions(x)])).toEqual([[taken!.endpointId, ["third"]]]);

    // The endpoints now wait on different events; the next change goes to both, with no new event.
    await emitPageChange(env, pageId, { action: "fourth", userId, via: "ai" });
    const later = await waiting(pageId);
    expect(later).toHaveLength(2);
    expect(actions(later.find((x) => x.id === left!.id)!)).toEqual(["second", "third", "fourth"]);
    expect(actions(later.find((x) => x.id === fresh[0]!.id)!)).toEqual(["third", "fourth"]);
  });

  it("waits a minute from a delivery that's being sent, not two", async () => {
    const userId = await makeUser();
    const page = await createPage(db(), userId, uniqueHandle("gth"));
    const { endpoint } = await addEndpoint(env, { pageId: page.id, userId, role: "owner" }, { url: `https://hooks.example.com/${page.handle}`, events: ["page.changed"] });
    const now = Date.now();
    // Taken by a run a moment ago and still on its way: tried, not finished.
    await db().insert(webhookDeliveries).values({ id: `d${now}`, endpointId: endpoint.id, pageId: page.id, eventId: "evt_going", event: "page.changed", payloadJson: '{"data":{"changes":[]}}', status: "pending", nextAt: now + 60_000, lastTryAt: now, createdAt: now });
    await emitPageChange(env, page.id, { action: "next", userId, via: "editor" });
    const [fresh] = (await pageChanges(page.id)).filter((x) => x.eventId !== "evt_going");
    expect(Math.abs(fresh!.nextAt - (now + 60_000))).toBeLessThan(1_000);
  });

  it("keeps gathering into an event held for the day's limit", async () => {
    const none = { ...env, PLAN_LIMITS: '{"free":{"webhookDeliveriesPerDay":0}}' } as Env;
    const { pageId, userId } = await gathering(1, none);
    await emitPageChange(none, pageId, { action: "second", userId, via: "ai" });
    const all = await pageChanges(pageId);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: "held" });
    expect(actions(all[0]!)).toEqual(["first", "second"]);
  });
});

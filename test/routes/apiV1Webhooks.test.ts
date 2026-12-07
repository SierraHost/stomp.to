import { afterEach, describe, expect, it, vi } from "vitest";
import { pageMembers } from "../../src/worker/db/schema";
import { setWebhookFetcher } from "../../src/worker/services/webhooks";
import { json, makeKey, owner, userIdOf, v1 } from "../api";
import { noWebhookNetwork, receiver } from "../fixtures/webhooks";
import { db, signIn } from "../helpers";

afterEach(() => setWebhookFetcher(noWebhookNetwork));

type Err = { error: string; message: string };
type Hook = { id: string; url: string; events: string[]; secret?: string };

async function withKeys() {
  const o = await owner("hook");
  const editorCookie = await signIn();
  await db().insert(pageMembers).values({ pageId: o.page.id, userId: await userIdOf(editorCookie), role: "editor", addedBy: o.userId, addedAt: Date.now() });
  return { ...o, key: await makeKey(o.cookie), editorKey: await makeKey(editorCookie), at: (path: string) => `/pages/@${o.handle}${path}` };
}

describe("webhooks through the REST API", () => {
  it("subscribes, lists, tests, shows deliveries and unsubscribes", async () => {
    const o = await withKeys();
    const r = receiver();
    const made = await v1(o.at("/webhooks"), o.key, { method: "POST", json: { url: "https://hooks.example.com/zap", events: ["message.received", "page.changed"] } });
    expect(made.status).toBe(201);
    const hook = await json<Hook>(made);
    expect(hook).toMatchObject({ url: "https://hooks.example.com/zap", events: ["message.received", "page.changed"] });
    expect(hook.secret).toMatch(/^stomp_whsec_[0-9a-f]{48}$/);

    const list = await json<{ data: Hook[]; next: null }>(await v1(o.at("/webhooks"), o.key));
    expect(list.data.map((h) => h.id)).toEqual([hook.id]);
    expect(JSON.stringify(list)).not.toContain(hook.secret!);

    const tested = await v1(o.at(`/webhooks/${hook.id}/test`), o.key, { method: "POST" });
    expect(tested.status).toBe(200);
    expect(await json(tested)).toMatchObject({ event: "webhook.test", status: "sent" });
    expect(r.calls.map((c) => c.json.event)).toEqual(["webhook.test"]);
    expect(await r.verify(r.calls[0]!, hook.secret!)).toBe(true);

    const deliveries = await json<{ data: { event: string }[] }>(await v1(o.at(`/webhooks/${hook.id}/deliveries`), o.key));
    expect(deliveries.data.map((d) => d.event)).toEqual(["webhook.test"]);

    const changed = await v1(o.at(`/webhooks/${hook.id}`), o.key, { method: "PATCH", json: { events: ["page.changed"] } });
    expect(await json(changed)).toMatchObject({ id: hook.id, events: ["page.changed"] });

    const removed = await v1(o.at(`/webhooks/${hook.id}`), o.key, { method: "DELETE" });
    expect(await json(removed)).toEqual({ deleted: true, id: hook.id });
    expect((await json<{ data: Hook[] }>(await v1(o.at("/webhooks"), o.key))).data).toEqual([]);
  });

  it("sends page.changed for a change made through the API, naming the key", async () => {
    const o = await withKeys();
    const r = receiver();
    expect((await v1(o.at("/webhooks"), o.key, { method: "POST", json: { url: "https://hooks.example.com/changes", events: ["page.changed"] } })).status).toBe(201);
    expect((await v1(o.at("/blocks"), o.key, { method: "POST", json: { type: "header", text: "From a script" } })).status).toBe(201);
    await vi.waitFor(() => expect(r.calls).toHaveLength(1));
    expect(r.calls[0]!.json).toMatchObject({ event: "page.changed", data: { changes: [{ action: "added a block", by: { id: o.userId }, via: "api" }] } });
  });

  it("is for the page's owner and admins, with write access, and https addresses only", async () => {
    const o = await withKeys();
    for (const [method, path] of [
      ["GET", "/webhooks"],
      ["POST", "/webhooks"],
      ["DELETE", "/webhooks/x"],
      ["GET", "/webhooks/x/deliveries"],
      ["POST", "/webhooks/x/test"],
    ] as const) {
      const res = await v1(o.at(path), o.editorKey, { method, ...(method === "POST" && { json: { url: "https://hooks.example.com/a", events: ["order.paid"] } }) });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    const readKey = await makeKey(o.cookie, { access: "read" });
    expect((await v1(o.at("/webhooks"), readKey, { method: "POST", json: { url: "https://hooks.example.com/a", events: ["order.paid"] } })).status).toBe(403);
    const plain = await v1(o.at("/webhooks"), o.key, { method: "POST", json: { url: "http://hooks.example.com/a", events: ["order.paid"] } });
    expect(plain.status).toBe(400);
    expect((await json<Err>(plain)).message).toBe("Use an https:// address.");
  });
});

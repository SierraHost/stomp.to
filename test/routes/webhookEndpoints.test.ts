import { describe, expect, it, afterEach } from "vitest";
import type { WebhookDeliveryView, WebhookEndpointView } from "../../src/shared/webhooks";
import type { PageView } from "../../src/worker/services/pages";
import { setWebhookFetcher } from "../../src/worker/services/webhooks";
import { noWebhookNetwork, receiver } from "../fixtures/webhooks";
import { call, signIn, uniqueHandle } from "../helpers";

afterEach(() => setWebhookFetcher(noWebhookNetwork));

async function owner() {
  const cookie = await signIn(`${uniqueHandle("own")}@example.com`);
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("hk") } })).json()) as PageView;
  return { cookie, page };
}

/** Someone invited to the owner's page with `role`, signed in with that page open. */
async function helper(ownerCookie: string, role: "editor" | "admin") {
  const email = `${uniqueHandle("help")}@example.com`;
  const { devLink } = (await (await call("/api/page/people", { method: "POST", cookie: ownerCookie, json: { email, role } })).json()) as { devLink: string };
  const cookie = await signIn(email);
  const accept = await call("/invite", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: new URL(devLink).searchParams.get("t")! }).toString() });
  return `${cookie}; ${(accept.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0]}`;
}

describe("Settings → Webhooks", () => {
  it("adds, lists, changes, tests, logs and removes an endpoint", async () => {
    const { cookie } = await owner();
    const added = await call("/api/page/webhooks", { method: "POST", cookie, json: { url: "https://hooks.example.com/a", events: ["message.received"] } });
    expect(added.status).toBe(200);
    const { endpoint, signingSecret } = (await added.json()) as { endpoint: WebhookEndpointView; signingSecret: string };
    expect(signingSecret).toMatch(/^stomp_whsec_/);

    const listed = await call("/api/page/webhooks", { cookie });
    const body = await listed.text();
    expect(body).not.toContain(signingSecret);
    expect(JSON.parse(body)).toEqual({ ready: true, endpoints: [endpoint], limit: 5, deliveries: { today: 0, limit: 500 } });

    const patched = await call(`/api/page/webhooks/${endpoint.id}`, { method: "PATCH", cookie, json: { events: ["page.changed", "order.paid"] } });
    expect(((await patched.json()) as WebhookEndpointView).events).toEqual(["order.paid", "page.changed"]);

    const r = receiver();
    const tested = await call(`/api/page/webhooks/${endpoint.id}/test`, { method: "POST", cookie });
    expect(await tested.json()).toMatchObject({ event: "webhook.test", status: "sent", statusCode: 200 });
    expect(r.calls.map((c) => c.json.event)).toEqual(["webhook.test"]);
    expect(await r.verify(r.calls[0]!, signingSecret)).toBe(true);

    const log = (await (await call(`/api/page/webhooks/${endpoint.id}/deliveries`, { cookie })).json()) as { deliveries: WebhookDeliveryView[] };
    expect(log.deliveries).toHaveLength(1);
    expect(((await (await call("/api/page/webhooks", { cookie })).json()) as { deliveries: { today: number } }).deliveries.today).toBe(1);

    expect(await (await call(`/api/page/webhooks/${endpoint.id}`, { method: "DELETE", cookie })).json()).toEqual({ ok: true });
    expect(((await (await call("/api/page/webhooks", { cookie })).json()) as { endpoints: unknown[] }).endpoints).toEqual([]);
  });

  it("is for owners and admins, signed in", async () => {
    const { cookie } = await owner();
    const editor = await helper(cookie, "editor");
    for (const res of [await call("/api/page/webhooks", { cookie: editor }), await call("/api/page/webhooks", { method: "POST", cookie: editor, json: { url: "https://hooks.example.com/e", events: ["order.paid"] } })]) {
      expect(res.status).toBe(401);
      expect(((await res.json()) as { message: string }).message).toBe("Only the page's owner or an admin can do that.");
    }
    const admin = await helper(cookie, "admin");
    expect((await call("/api/page/webhooks", { method: "POST", cookie: admin, json: { url: "https://hooks.example.com/ad", events: ["order.paid"] } })).status).toBe(200);
    expect((await call("/api/page/webhooks")).status).toBe(401);
  });

  it("doesn't reach another page's endpoints, and explains a bad address", async () => {
    const [mine, theirs] = [await owner(), await owner()];
    const { endpoint } = (await (await call("/api/page/webhooks", { method: "POST", cookie: theirs.cookie, json: { url: "https://hooks.example.com/t", events: ["order.paid"] } })).json()) as { endpoint: WebhookEndpointView };
    for (const [method, path] of [["PATCH", ""], ["DELETE", ""], ["POST", "/test"], ["GET", "/deliveries"]] as const) {
      const res = await call(`/api/page/webhooks/${endpoint.id}${path}`, { method, cookie: mine.cookie, json: method === "PATCH" ? { paused: false } : undefined });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const bad = await call("/api/page/webhooks", { method: "POST", cookie: mine.cookie, json: { url: "http://hooks.example.com/x", events: ["order.paid"] } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { message: string }).message).toBe("Use an https:// address.");
  });
});

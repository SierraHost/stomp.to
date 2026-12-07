import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ConnectedApp } from "../../src/worker/services/connectedApps";
import type { PageView } from "../../src/worker/services/pages";
import { json, makeKey, userIdOf, v1 } from "../api";
import { call, signIn, uniqueHandle } from "../helpers";
import { oauthToken } from "../oauth";

const MCP_HEADERS = { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const mcp = (token: string) => call("/mcp", { method: "POST", json: INIT, headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` } });
type Hook = { id: string; addedBy: string };

async function person() {
  const email = `${uniqueHandle("app")}@example.com`;
  const cookie = await signIn(email);
  const handle = uniqueHandle("apps");
  (await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as PageView;
  return { email, cookie, handle };
}
const appsOf = async (cookie: string) => (await (await call("/api/account/apps", { cookie })).json()) as { apps: ConnectedApp[]; can: string };
const addHook = (token: string, handle: string, url: string) => v1(`/pages/@${handle}/webhooks`, token, { method: "POST", json: { url, events: ["message.received"] } });

describe("Settings → Connected apps", () => {
  it("lists the apps a person let in, and says what they can do", async () => {
    const p = await person();
    expect((await appsOf(p.cookie)).apps).toEqual([]);
    await oauthToken(p.cookie, "Test AI");
    const { apps, can } = await appsOf(p.cookie);
    expect(apps).toEqual([{ clientId: expect.any(String), name: "Test AI", connectedAt: expect.any(Number), webhooks: 0 }]);
    expect(Math.abs(apps[0]!.connectedAt - Date.now())).toBeLessThan(120_000);
    expect(can).toContain("webhooks");
    expect((await call("/api/account/apps")).status).toBe(401);
    expect((await call("/api/account/apps/nope", { method: "DELETE", cookie: p.cookie })).status).toBe(404);
  });

  it("disconnects an app at once, on MCP and the REST API, and removes the webhooks it added", async () => {
    const p = await person();
    const token = await oauthToken(p.cookie, "Test AI");
    const key = await makeKey(p.cookie);
    expect((await mcp(token)).status).toBe(200);
    expect((await v1("/me", token)).status).toBe(200);

    const byApp = await json<Hook>(await addHook(token, p.handle, "https://hooks.example.com/app"));
    expect(byApp.addedBy).toBe(`Test AI for ${p.email}`);
    const byKey = await json<Hook>(await addHook(key, p.handle, "https://hooks.example.com/key"));
    expect(byKey.addedBy).toBe(p.email);
    const listed = await json<{ data: Hook[] }>(await v1(`/pages/@${p.handle}/webhooks`, key));
    expect(listed.data.find((h) => h.id === byApp.id)!.addedBy).toBe(`Test AI for ${p.email}`);

    const [app] = (await appsOf(p.cookie)).apps;
    expect(app).toMatchObject({ name: "Test AI", webhooks: 1 });
    const gone = await call(`/api/account/apps/${encodeURIComponent(app!.clientId)}`, { method: "DELETE", cookie: p.cookie });
    expect(gone.status).toBe(200);
    expect(await gone.json()).toEqual({ removedWebhooks: 1 });

    expect((await mcp(token)).status).toBe(401);
    expect((await v1("/me", token)).status).toBe(401);
    expect((await appsOf(p.cookie)).apps).toEqual([]);
    expect((await json<{ data: Hook[] }>(await v1(`/pages/@${p.handle}/webhooks`, key))).data.map((h) => h.id)).toEqual([byKey.id]);
  });

  it("refuses a disconnected app's token at once, on MCP and the REST API, even while the provider still has it", async () => {
    const p = await person();
    const token = await oauthToken(p.cookie, "Test AI");
    expect((await mcp(token)).status).toBe(200);
    expect((await v1("/me", token)).status).toBe(200);
    // Only the D1 record, as if the provider's storage hadn't caught up yet.
    await env.DB.prepare("INSERT INTO revoked_grants (grant_id, user_id, revoked_at) VALUES (?, ?, ?)").bind(token.split(":")[1], await userIdOf(p.cookie), Date.now()).run();
    expect((await mcp(token)).status).toBe(401);
    expect((await v1("/me", token)).status).toBe(401);
  });

  it("lets apps add webhooks only once their record can be kept", async () => {
    const p = await person();
    const token = await oauthToken(p.cookie, "Test AI");
    const key = await makeKey(p.cookie);
    await env.DB.exec("DROP TABLE webhook_endpoint_apps");
    try {
      const refused = await addHook(token, p.handle, "https://hooks.example.com/early");
      expect(refused.status).toBe(503);
      expect((await addHook(key, p.handle, "https://hooks.example.com/key-early")).status).toBe(201);
      expect((await v1(`/pages/@${p.handle}/webhooks`, key)).status).toBe(200);
      const [app] = (await appsOf(p.cookie)).apps;
      expect(app).toMatchObject({ webhooks: 0 });
      expect((await call(`/api/account/apps/${encodeURIComponent(app!.clientId)}`, { method: "DELETE", cookie: p.cookie })).status).toBe(200);
      expect((await v1("/me", token)).status).toBe(401);
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `webhook_endpoint_apps`")))!;
      for (const q of m.queries.filter((q) => q.includes("webhook_endpoint_apps"))) await env.DB.prepare(q).run();
    }
  });
});

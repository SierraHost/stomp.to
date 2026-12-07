import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import { disconnectApp } from "../../src/worker/services/connectedApps";
import { createPage } from "../../src/worker/services/pages";
import { addEndpoint } from "../../src/worker/services/webhooks";
import { makeUser, uniqueHandle, db } from "../helpers";

const count = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;

/** A person whose page has a webhook an app (client c1, grant g1) added for them. */
async function withAppWebhook() {
  const userId = await makeUser();
  const page = await createPage(db(), userId, uniqueHandle("dis"));
  const { endpoint } = await addEndpoint(env, { pageId: page.id, userId, role: "owner" }, { url: `https://hooks.example.com/${page.handle}`, events: ["order.paid"] }, { clientId: "c1", clientName: "Zap", grantId: "g1" });
  return { userId, endpointId: endpoint.id };
}

/** The OAuth provider's helpers, played: the grants it holds, and what Disconnect did by the time it revoked one. */
function provider(grants: { id: string; clientId: string }[], onRevoke: (grantId: string) => Promise<void> = async () => {}) {
  const revoked: string[] = [];
  const helpers = {
    listUserGrants: async (userId: string) => ({ items: grants.map((g) => ({ ...g, userId, scope: ["page"], metadata: {}, createdAt: 1_796_000_000 })), cursor: undefined }),
    revokeGrant: async (grantId: string) => {
      await onRevoke(grantId);
      revoked.push(grantId);
    },
    lookupClient: async () => ({ clientName: "Zap" }),
  };
  return { env: { ...env, OAUTH_PROVIDER: helpers } as unknown as Env, revoked };
}

describe("disconnecting an app", () => {
  it("refuses its tokens and removes its webhooks before it revokes the grant at the provider", async () => {
    const { userId, endpointId } = await withAppWebhook();
    const seen: { webhooks: number; revoked: number }[] = [];
    const p = provider([{ id: "g1", clientId: "c1" }], async () => {
      seen.push({ webhooks: await count("SELECT count(*) AS n FROM webhook_endpoints WHERE id = ?", endpointId), revoked: await count("SELECT count(*) AS n FROM revoked_grants WHERE grant_id = 'g1' AND user_id = ?", userId) });
    });
    expect(await disconnectApp(p.env, userId, "c1")).toEqual({ removedWebhooks: 1 });
    expect(p.revoked).toEqual(["g1"]);
    expect(seen).toEqual([{ webhooks: 0, revoked: 1 }]);
  });

  it("finishes on a retry: removes webhooks left behind once no grant remains, then says it's gone", async () => {
    const { userId, endpointId } = await withAppWebhook();
    const p = provider([]);
    expect(await disconnectApp(p.env, userId, "c1")).toEqual({ removedWebhooks: 1 });
    expect(await count("SELECT count(*) AS n FROM webhook_endpoints WHERE id = ?", endpointId)).toBe(0);
    await expect(disconnectApp(p.env, userId, "c1")).rejects.toMatchObject({ code: "not_found" });
  });
});

/**
 * Settings → Connected apps: the apps a person let in with OAuth (AI apps over MCP, and apps such as Zapier on the REST
 * API), one row per app, and Disconnect. Disconnecting revokes every grant the person gave that app, so its tokens stop
 * at once on /mcp and /api/v1, and removes the webhook endpoints it added for them (services/webhooks.ts AppOrigin), so
 * nothing keeps sending to it. The grants live in the OAuth provider's storage; the webhooks' record in D1.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { orEmpty } from "../auth/crypto";
import { getDb } from "../db/client";
import { webhookEndpointApps, webhookEndpoints } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { recordRevokedGrants } from "./revokedGrants";

export type ConnectedApp = {
  clientId: string;
  /** The app's name as it registered. */
  name: string;
  /** When it was first connected, in ms. */
  connectedAt: number;
  /** Webhook endpoints it added for this person, on any page. */
  webhooks: number;
};

/** What a connected app can do, in plain words, for Settings. */
export const CONNECTED_APP_CAN =
  "It can change the pages you manage and read their stats, and, where you're an owner or admin, read subscribers, messages, contacts and sales and send new ones to an address it picks (webhooks).";

type Grant = Awaited<ReturnType<OAuthHelpers["listUserGrants"]>>["items"][number];

function provider(env: Env): OAuthHelpers {
  const p = env.OAUTH_PROVIDER as OAuthHelpers | undefined;
  if (!p?.listUserGrants) throw new ServiceError("not_ready", "Connected apps are almost ready. Try again in a little while.");
  return p;
}

/** Every grant this person gave, all pages of the provider's list. */
async function grantsOf(env: Env, userId: string): Promise<Grant[]> {
  const out: Grant[] = [];
  let cursor: string | undefined;
  do {
    const page = await provider(env).listUserGrants(userId, { limit: 1000, ...(cursor && { cursor }) });
    out.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return out;
}

/** The provider's times are Unix seconds; ours are ms. */
const ms = (t: number) => (t < 1e12 ? t * 1000 : t);

/** The apps this person connected, newest first, with how many webhooks each added for them. */
export async function listConnectedApps(env: Env, userId: string): Promise<ConnectedApp[]> {
  const byClient = new Map<string, Grant[]>();
  for (const g of await grantsOf(env, userId)) byClient.set(g.clientId, [...(byClient.get(g.clientId) ?? []), g]);
  if (!byClient.size) return [];
  const counts = await orEmpty(
    () =>
      getDb(env.DB)
        .select({ clientId: webhookEndpointApps.clientId, name: webhookEndpointApps.clientName })
        .from(webhookEndpointApps)
        .where(and(eq(webhookEndpointApps.userId, userId), inArray(webhookEndpointApps.clientId, [...byClient.keys()]))),
    [] as { clientId: string; name: string }[],
  );
  const apps = await Promise.all(
    [...byClient].map(async ([clientId, grants]): Promise<ConnectedApp> => {
      const client = await provider(env)
        .lookupClient(clientId)
        .catch(() => null);
      const kept = counts.find((c) => c.clientId === clientId)?.name;
      return {
        clientId,
        name: client?.clientName?.trim().slice(0, 60) || kept || "An app",
        connectedAt: Math.min(...grants.map((g) => ms(g.createdAt))),
        webhooks: counts.filter((c) => c.clientId === clientId).length,
      };
    }),
  );
  return apps.sort((a, b) => b.connectedAt - a.connectedAt);
}

/**
 * Disconnects an app, in an order that a retry can finish: first its grants are noted as disconnected in D1, so its
 * tokens are refused at once and it can't add a webhook meanwhile; then the webhook endpoints it added for this person
 * are removed; then the grants are revoked at the provider. A retry after a failure partway finds what's left, so
 * endpoints left behind by an earlier try are removed even once no grant remains. Says how many endpoints went.
 */
export async function disconnectApp(env: Env, userId: string, clientId: string): Promise<{ removedWebhooks: number }> {
  const db = getDb(env.DB);
  const madeByApp = and(eq(webhookEndpointApps.userId, userId), eq(webhookEndpointApps.clientId, clientId));
  const [grants, leftBehind] = await Promise.all([
    grantsOf(env, userId).then((list) => list.filter((g) => g.clientId === clientId)),
    orEmpty(async () => (await db.select({ id: webhookEndpointApps.endpointId }).from(webhookEndpointApps).where(madeByApp).limit(1)).length > 0, false),
  ]);
  if (!grants.length && !leftBehind) throw new ServiceError("not_found", "That app isn't connected.");
  await orEmpty(
    () =>
      recordRevokedGrants(
        db,
        userId,
        grants.map((g) => g.id),
      ),
    undefined,
  );
  const removed = await orEmpty(async () => {
    const made = db.select({ id: webhookEndpointApps.endpointId }).from(webhookEndpointApps).where(madeByApp);
    // Their waiting deliveries, log and app record go with them (foreign keys).
    return (await db.delete(webhookEndpoints).where(inArray(webhookEndpoints.id, made)).returning({ id: webhookEndpoints.id })).length;
  }, 0);
  for (const g of grants) await provider(env).revokeGrant(g.id, userId);
  return { removedWebhooks: removed };
}

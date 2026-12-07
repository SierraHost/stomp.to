import { webhookInputSchema, webhookPatchSchema } from "../../../shared/webhooks";
import { type Actor, addEndpoint, listDeliveries, listEndpoints, removeEndpoint, sendTest, updateEndpoint } from "../../services/webhooks";
import { describeCredential } from "../../services/credentials";
import type { Endpoint } from "./endpoint";

const actorOf = (c: Parameters<Endpoint["run"]>[0]): Actor => ({ pageId: c.var.pageId, userId: c.var.credential.userId, role: c.var.role });
const idOf = (c: Parameters<Endpoint["run"]>[0]) => c.req.param("id") ?? "";

/**
 * A page's signed webhook endpoints (services/webhooks.ts): what Zapier and other apps subscribe to (REST hooks), for the
 * page's owner and admins only, since events carry emails and phone numbers. An endpoint is charged to whoever makes it.
 * The signing secret is shown once, when the endpoint is made.
 */
export const webhookEndpoints: Endpoint[] = [
  {
    method: "get",
    path: "/pages/:page/webhooks",
    summary: "The page's webhook endpoints: each one's address, events and state (never its signing secret).",
    access: "read",
    admin: true,
    run: async (c) => ({ data: await listEndpoints(c.env, actorOf(c)), next: null }),
  },
  {
    method: "post",
    path: "/pages/:page/webhooks",
    summary: "Subscribes an https address to some of the page's events. Answers with the endpoint and its signing secret, shown only here.",
    access: "write",
    admin: true,
    activity: "changed webhooks",
    body: webhookInputSchema,
    status: 201,
    run: async (c, { raw }) => {
      // Made by an OAuth app: kept with the app, so disconnecting it in Settings → Connected apps removes the endpoint.
      const cred = c.var.credential;
      const via = cred.kind === "oauth" && cred.clientId ? { clientId: cred.clientId, clientName: await describeCredential(c.env, cred), grantId: cred.id } : undefined;
      const { endpoint, signingSecret } = await addEndpoint(c.env, actorOf(c), raw, via);
      return { ...endpoint, secret: signingSecret };
    },
  },
  {
    method: "patch",
    path: "/pages/:page/webhooks/:id",
    summary: 'Changes an endpoint\'s events, or turns a paused one back on with "paused": false.',
    access: "write",
    admin: true,
    activity: "changed webhooks",
    body: webhookPatchSchema,
    run: async (c, { raw }) => updateEndpoint(c.env, actorOf(c), idOf(c), raw),
  },
  {
    method: "delete",
    path: "/pages/:page/webhooks/:id",
    summary: "Unsubscribes an endpoint: nothing more is sent to it.",
    access: "write",
    admin: true,
    activity: "changed webhooks",
    run: async (c) => {
      await removeEndpoint(c.env, actorOf(c), idOf(c));
      return { deleted: true, id: idOf(c) };
    },
  },
  {
    method: "get",
    path: "/pages/:page/webhooks/:id/deliveries",
    summary: "An endpoint's recent deliveries, newest first: each one's event, state, status code and error (never what it sent).",
    access: "read",
    admin: true,
    run: async (c) => ({ data: await listDeliveries(c.env, actorOf(c), idOf(c)), next: null }),
  },
  {
    method: "post",
    path: "/pages/:page/webhooks/:id/test",
    summary: "Sends the endpoint a webhook.test event now, once, and answers with how it went.",
    access: "write",
    admin: true,
    run: async (c) => sendTest(c.env, actorOf(c), idOf(c)),
  },
];

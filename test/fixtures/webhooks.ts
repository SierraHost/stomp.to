import type { WebhookPayload } from "../../src/shared/webhooks";
import { setWebhookFetcher, signWebhook } from "../../src/worker/services/webhooks";

/** One request a webhook endpoint got. */
export type Received = { url: string; headers: Headers; body: string; json: WebhookPayload<any> };

/** What test/setup.ts plugs in: webhooks never touch the network unless a test answers them. */
export const noWebhookNetwork = async () => new Response("no network in tests", { status: 503 });

/**
 * Plays every webhook receiver: records each request and answers with `handler` (200 "ok" by default). `verify`
 * checks a request's signature with an endpoint's secret, as a receiver would.
 */
export function receiver(handler: (c: Received) => Response | Promise<Response> = () => new Response("ok")) {
  const calls: Received[] = [];
  setWebhookFetcher(async (url, init) => {
    const body = typeof init.body === "string" ? init.body : "";
    const c: Received = { url, headers: new Headers(init.headers), body, json: JSON.parse(body) as WebhookPayload<any> };
    calls.push(c);
    return handler(c);
  });
  return {
    calls,
    async verify(c: Received, secret: string) {
      return c.headers.get("x-stomp-signature") === (await signWebhook(secret, Number(c.headers.get("x-stomp-timestamp")), c.body));
    },
  };
}

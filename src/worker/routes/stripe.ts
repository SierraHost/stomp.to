import { Hono } from "hono";
import { platformBilling } from "../billing";
import type { AppEnv } from "../env";
import { paymentsFor } from "../payments";
import { handlePaymentEvent } from "../services/orders";
import { storeEnabled } from "../services/store";

/**
 * The webhooks. Their paths are the ones set in Stripe's Dashboard, but each goes through its seam:
 * /stripe/connect gets events from sellers' accounts (sales, refunds, disputes, account changes), read by the payments
 * provider (payments/) and handled in services/orders.ts; /stripe/platform gets stomp.to's own billing events (Pro),
 * handled by platform billing (billing/). Each has its own signing secret. Neither exists while the store is off.
 */
export const stripeRoutes = new Hono<AppEnv>()
  .use("/stripe/*", async (c, next) => {
    if (!storeEnabled(c.env)) return c.json({ error: "not_found", message: "Not found." }, 404);
    await next();
  })
  // Sales, refunds and disputes: 200 once the work is done (or for an event the store doesn't act on), 503 when the
  // provider didn't answer, so the event is sent again.
  .post("/stripe/connect", async (c) => {
    const event = await paymentsFor(c.env).parseWebhook(c.req.raw);
    if (event) await handlePaymentEvent(c.env, event, { origin: new URL(c.req.url).origin, defer: (work) => c.executionCtx.waitUntil(work) });
    return c.json({ received: true });
  })
  // Pro: the same answers as /stripe/connect.
  .post("/stripe/platform", async (c) => {
    await platformBilling(c.env).handleWebhook(c.req.raw);
    return c.json({ received: true });
  });

import { Hono } from "hono";
import { getDb } from "../db/client";
import type { AppEnv } from "../env";
import { ServiceError } from "../errors";
import { allow } from "../limits";
import { buildPublicMcpServer } from "../mcp/public";
import { privateView } from "../render/machine";
import { handleMcp, methodNotAllowed, preflight, withCors } from "../mcp/transport";
import { getPageByHandle } from "../services/pages";
import { remindMe } from "../services/releases";
import { sendMessage, subscribe } from "../services/visitors";
import { originOf } from "./respond";

export const publicMcpRoutes = new Hono<AppEnv>().all("/:handle/mcp", async (c) => {
  if (c.req.method === "OPTIONS") return preflight();
  if (c.req.method !== "POST") return methodNotAllowed();
  const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
  if (!page) return withCors(Response.json({ error: "not_found", message: "No stomp.to page has that handle." }, { status: 404 }));
  // The site's address, also when the request came through the page's own domain (its emails link to the site).
  const origin = originOf(c);
  // A private page tells visitors' AI only its name and that it's private.
  const visible = page.settings.private ? privateView(page) : page;
  const limited = async () => {
    if (!(await allow(c.env.VISITOR_LIMITER, c.req.raw, "visitor"))) throw new ServiceError("rate_limited", "Too many requests. Try again in a minute.");
  };
  return handleMcp(
    c.req.raw,
    buildPublicMcpServer(visible, origin, {
      subscribe: async (email) => {
        await limited();
        await subscribe(c.env, page, email, "mcp", origin);
      },
      sendMessage: async (input) => {
        await limited();
        await sendMessage(c.env, page, input, "mcp", origin);
      },
      remind: async (blockId, email) => {
        await limited();
        await remindMe(c.env, page, blockId, email, "mcp", origin);
      },
    }),
  );
});

import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import type { AppEnv } from "./env";
import { ServiceError } from "./errors";
import { siteRules, withSiteRules } from "./moderation";
import type { SiteOptions } from "./options";
import { adminRoutes } from "./routes/admin";
import { apiRoutes } from "./routes/api";
import { authRoutes } from "./routes/auth";
import { oauthRoutes } from "./routes/oauth";
import { publicMcpRoutes } from "./routes/mcp-public";
import { publicRoutes } from "./routes/public";
import { stripeRoutes } from "./routes/stripe";
import { apiV1Routes } from "./routes/v1";

/**
 * The Hono app: the editor API, sign-in, OAuth, the MCP servers' routes and the public pages. A site's options
 * (options.ts) add its routes ahead of the public pages, and its moderation rules to the core's for this app's
 * requests (moderation.ts). Building an app changes nothing outside it.
 */
export function createApp(site: SiteOptions = {}) {
  const rules = siteRules(site);
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ error: err.code, message: err.message }, err.status);
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof ZodError) {
      const first = err.issues[0];
      return c.json({ error: "invalid_input", message: first?.message ?? "Invalid input.", issues: err.issues }, 400);
    }
    if (err instanceof SyntaxError) return c.json({ error: "invalid_input", message: "Malformed JSON." }, 400);
    console.error(err);
    return c.json({ error: "internal", message: "Something went wrong." }, 500);
  });

  // Every handler can read the site's options (routes/respond.tsx renders pages with its chrome), and every check runs
  // with the site's moderation rules.
  app.use(async (c, next) => {
    c.set("site", site);
    await withSiteRules(rules, next);
  });
  // The REST API (routes/v1/) comes first: it takes a bearer token and never a cookie, so the CSRF check below, which
  // would refuse a script's DELETE that sends no content type, isn't for it.
  app.route("/", apiV1Routes);
  // Backstop to SameSite=Lax cookies: form-encoded or text/plain API writes must come from our own origin.
  app.use("/api/*", csrf());
  app.get("/api/health", (c) => c.json({ ok: true }));
  app.route("/", authRoutes);
  app.route("/", apiRoutes);
  app.route("/", oauthRoutes);
  app.route("/", publicMcpRoutes);
  app.route("/", stripeRoutes);
  app.route("/", adminRoutes);
  if (site.routes) app.route("/", site.routes);
  app.route("/", publicRoutes);
  return app;
}

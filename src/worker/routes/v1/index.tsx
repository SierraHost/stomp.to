/** @jsxImportSource hono/jsx */
/**
 * The REST API, version 1, at /api/v1: what the owner MCP tools do, for scripts (API keys) and apps such as Zapier
 * (OAuth tokens), through the same services and checks as the editor. It's mounted before the editor API and its CSRF
 * check (app.ts): it takes only a bearer token, never the session cookie, and sends no CORS headers, since keys don't
 * belong in browsers. Every answer is JSON and never cached.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "../../env";
import { credentialFor } from "../../services/credentials";
import { apiError, type Endpoint, errorAnswer, refusedAfterSignIn, register } from "./endpoint";
import { audienceEndpoints } from "./audience";
import { contentEndpoints } from "./content";
import { pageEndpoints } from "./pages";
import { webhookEndpoints } from "./webhooks";
import { ApiReferencePage, openApiDocument } from "./reference";
import { html } from "../respond";

/** Every endpoint, in the order the reference lists them. */
export const ENDPOINTS: Endpoint[] = [...pageEndpoints, ...contentEndpoints, ...audienceEndpoints, ...webhookEndpoints];

/** Requests may carry at most this much JSON. */
export const MAX_BODY = 262_144;

export const apiV1Routes = new Hono<AppEnv>();

apiV1Routes.onError((err, c) => errorAnswer(c, err));

apiV1Routes.use("/api/v1/*", async (c, next) => {
  await next();
  try {
    c.res.headers.set("cache-control", "no-store");
  } catch {
    c.res = new Response(c.res.body, c.res);
    c.res.headers.set("cache-control", "no-store");
  }
});

// The reference, public: the OpenAPI file and a page for people, at this site's own address.
apiV1Routes.get("/api/v1/openapi.json", (c) => c.json(openApiDocument(new URL(c.req.url).origin, ENDPOINTS)));
apiV1Routes.get("/api/docs", (c) => html(c, <ApiReferencePage origin={new URL(c.req.url).origin} endpoints={ENDPOINTS} />));

apiV1Routes.use("/api/v1/*", bodyLimit({ maxSize: MAX_BODY, onError: (c) => apiError(c, 413, "too_large", "Send at most 256 KB of JSON.") }));

// Sign-in: an API key or an OAuth access token, as "Authorization: Bearer <token>". 401 means only that: send one, or
// the one sent isn't valid (any longer).
apiV1Routes.use("/api/v1/*", async (c, next) => {
  const token = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("authorization") ?? "")?.[1];
  if (!token) {
    const res = apiError(c, 401, "unauthorized", 'Send an API key or an OAuth token as "Authorization: Bearer <token>".');
    res.headers.set("www-authenticate", "Bearer");
    return res;
  }
  const cred = await credentialFor(c.env, token);
  if (!cred) {
    const res = apiError(c, 401, "invalid_token", "That API key or token isn't valid. It may have been revoked or have expired.");
    res.headers.set("www-authenticate", 'Bearer error="invalid_token"');
    return res;
  }
  c.set("credential", cred);
  c.set("userId", cred.userId);
  await next();
});

register(apiV1Routes, ENDPOINTS);

// A route that doesn't exist, for a key or app that signed in: refused, and counted toward its minute.
apiV1Routes.all("/api/v1/*", (c) => refusedAfterSignIn(c, null, apiError(c, 404, "not_found", "There's no such API route. See /api/docs.")));

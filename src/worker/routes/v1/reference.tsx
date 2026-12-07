/** @jsxImportSource hono/jsx */
/**
 * The REST API's reference, written from the same list of endpoints that registers them (ENDPOINTS), so it can't drift:
 * an OpenAPI 3.1 file at /api/v1/openapi.json, and a page for people at /api/docs. Addresses come from the request, so
 * every copy of the software documents its own.
 */
import { z } from "zod";
import { Band, SiteShell } from "../../render/site";
import type { Endpoint } from "./endpoint";

const JSON_TYPE = "application/json";

/** "/pages/:page/blocks/:id" → "/pages/{page}/blocks/{id}". */
export const openApiPath = (path: string) => path.replace(/:([A-Za-z]+)/g, "{$1}");

const PATH_PARAMS: Record<string, string> = {
  page: "A page's id, its handle, or @handle.",
  id: "The id of the block, social icon, contact or order, from the list it's in.",
};

/** A zod schema as JSON Schema, as a client sends it (inputs before defaults and transforms). */
function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
}

type QueryParam = { name: string; required: boolean; description: string; schema: Record<string, unknown> };

/** An endpoint's query parameters, from its query schema. */
function queryParams(e: Endpoint): QueryParam[] {
  if (!e.query) return [];
  const s = jsonSchema(e.query) as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
  return Object.entries(s.properties ?? {}).map(([name, schema]) => {
    const { description = "", ...rest } = schema as { description?: string; default?: unknown };
    return { name, required: (s.required ?? []).includes(name) && rest.default === undefined, description, schema: rest };
  });
}

const pathParams = (e: Endpoint) => [...e.path.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]!);

const errorRef = (name: string) => ({ $ref: `#/components/responses/${name}` });

/** The OpenAPI 3.1 file for every endpoint, with this site's address. */
export function openApiDocument(origin: string, endpoints: Endpoint[]): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const e of endpoints) {
    const writes = e.method !== "get";
    const operation: Record<string, unknown> = {
      operationId: `${e.method}${openApiPath(e.path).replace(/[{}]/g, "").replace(/\/([a-z])/g, (_, ch: string) => ch.toUpperCase())}`,
      summary: e.summary,
      description: [e.access === "write" ? "Needs a key with read and write access." : "Any key can call it.", e.admin ? "Only the page's owner or an admin." : ""].filter(Boolean).join(" "),
      parameters: [
        ...pathParams(e).map((name) => ({ name, in: "path", required: true, description: PATH_PARAMS[name] ?? "", schema: { type: "string" } })),
        ...queryParams(e).map((p) => ({ name: p.name, in: "query", required: p.required, description: p.description, schema: p.schema })),
      ],
      ...(e.body && { requestBody: { required: true, content: { [JSON_TYPE]: { schema: jsonSchema(e.body) } } } }),
      responses: {
        [String(e.status ?? 200)]: { description: e.status === 201 ? "Made." : "Done." },
        "400": errorRef("BadRequest"),
        "401": errorRef("Unauthorized"),
        "403": errorRef("Forbidden"),
        "404": errorRef("NotFound"),
        ...(writes && { "409": errorRef("Conflict"), "413": errorRef("TooLarge"), "422": errorRef("Refused") }),
        "429": errorRef("RateLimited"),
        "503": errorRef("NotReady"),
      },
    };
    (paths[openApiPath(e.path)] ??= {})[e.method] = operation;
  }
  const error = (description: string, headers?: Record<string, unknown>) => ({ description, ...(headers && { headers }), content: { [JSON_TYPE]: { schema: { $ref: "#/components/schemas/Error" } } } });
  const header = (description: string) => ({ description, schema: { type: "integer" } });
  return {
    openapi: "3.1.0",
    info: {
      title: "stomp.to REST API",
      version: "1",
      description: `Work on the pages you manage from your own scripts and apps. Reference: ${origin}/api/docs`,
    },
    servers: [{ url: `${origin}/api/v1` }],
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "An API key from Settings → API keys (stomp_sk_…), or an OAuth access token from this site." },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error", "message"],
          properties: { error: { type: "string", description: "A code, like forbidden or rate_limited." }, message: { type: "string", description: "What went wrong, in a plain sentence." } },
        },
      },
      responses: {
        BadRequest: error("Some of the input isn't valid (invalid_input)."),
        Unauthorized: error("No token was sent, or it isn't valid any more (unauthorized, invalid_token). Sign in again."),
        Forbidden: error("The key or app can't do this: it only reads, your role on the page doesn't allow it, the key doesn't include the page, or the page requires a passkey (forbidden, passkey_required)."),
        NotFound: error("There's no such page, item or route for you (not_found)."),
        Conflict: error("The handle is taken, or an Idempotency-Key was used for a different request or is still running (conflict)."),
        TooLarge: error("The body is over 256 KB (too_large)."),
        Refused: error("The words or link break the rules, or a limit is reached (content_blocked, limit_reached)."),
        RateLimited: error("Over the calls allowed this minute or today (rate_limited). Wait Retry-After seconds.", {
          "Retry-After": header("Seconds to wait before trying again."),
          "X-RateLimit-Limit": header("Calls allowed today."),
          "X-RateLimit-Remaining": header("Calls left today."),
          "X-RateLimit-Reset": header("When today's count starts again, in Unix seconds."),
          "X-RateLimit-Minute-Limit": header("Calls this key or app may make this minute."),
          "X-RateLimit-Minute-Remaining": header("Calls left this minute."),
          "X-RateLimit-Minute-Reset": header("When the minute's count starts again, in Unix seconds."),
        }),
        NotReady: error("Something is almost ready on this site; try again in a little while (not_ready)."),
      },
    },
  };
}

/** Which part of the reference an endpoint goes in. */
function groupOf(e: Endpoint): string {
  if (/\/(subscribers|messages|contacts|orders|stats)/.test(e.path)) return "Audience, sales and stats";
  if (/\/webhooks/.test(e.path)) return "Webhooks";
  if (/\/(profile|theme|blocks|socials)/.test(e.path)) return "Profile, design, blocks and social icons";
  return "You and your pages";
}

function EndpointDoc({ e }: { e: Endpoint }) {
  const query = queryParams(e);
  const path = openApiPath(e.path);
  return (
    <article class="endpoint" id={`${e.method}-${path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`}>
      <h3 class="h3">
        <code>
          {e.method.toUpperCase()} {path}
        </code>
      </h3>
      <p>{e.summary}</p>
      <p class="who">
        {e.access === "write" ? "Read and write keys and apps." : "Any key or app."}
        {e.admin ? " Only the page's owner or an admin." : ""}
        {e.status === 201 ? " Answers 201 with what it made." : ""}
      </p>
      {query.length > 0 && (
        <ul class="params">
          {query.map((p) => (
            <li>
              <code>{p.name}</code>
              {p.description ? `: ${p.description}` : ""}
            </li>
          ))}
        </ul>
      )}
      {e.body && (
        <details>
          <summary>What to send (JSON Schema)</summary>
          <pre>{JSON.stringify(jsonSchema(e.body), null, 2)}</pre>
        </details>
      )}
    </article>
  );
}

const DOC_CSS = `.endpoint{border-top:1px solid rgb(0 0 0/.08);padding:20px 0}.endpoint h3 code{background:none;padding:0;font-size:17px;overflow-wrap:anywhere}
.endpoint .who{color:#555;font-size:15px}.params{margin:8px 0;padding-left:20px}
.endpoint pre,.ref pre{background:#f4f4f2;border-radius:12px;padding:14px;overflow-x:auto;font-size:13px;line-height:1.45;max-width:100%}
.endpoint details summary{cursor:pointer;font-weight:600;margin:6px 0}.ref h2{margin-top:36px}`;

/** /api/docs: how to sign in, the limits, retries, errors and paging, then every endpoint. */
export function ApiReferencePage({ origin, endpoints }: { origin: string; endpoints: Endpoint[] }) {
  const base = `${origin}/api/v1`;
  const groups = new Map<string, Endpoint[]>();
  for (const e of endpoints) groups.set(groupOf(e), [...(groups.get(groupOf(e)) ?? []), e]);
  return (
    <SiteShell origin={origin} path="/api/docs" title="REST API reference" description="Work on the pages you manage from your own scripts and apps: keys, limits, errors and every endpoint." css={DOC_CSS}>
      <Band hero>
        <div class="grid">
          <div class="c-8">
            <span class="eyebrow">For developers</span>
            <h1 class="display">REST API</h1>
            <p class="lede">
              Read and change the pages you manage from your own scripts and apps: their blocks, profile and design, their subscribers, messages, contacts, sales and
              stats, and the webhooks that send you their events. Every change goes through the same checks as the editor.
            </p>
            <p>
              Base address: <code>{base}</code>. OpenAPI file: <a href="/api/v1/openapi.json">{`${base}/openapi.json`}</a>
            </p>
          </div>
        </div>
      </Band>
      <Band tone="white">
        <div class="ref">
          <h2 class="h2">Sign in</h2>
          <p>
            Make an API key in the editor, under Settings → API keys: name it, choose read only or read and write, and choose its pages, or every page you manage. It's
            shown once, so keep it somewhere safe. Send it with every call, here from an environment variable that holds it:
          </p>
          <pre>{`curl -H "Authorization: Bearer $STOMP_API_KEY" ${base}/me`}</pre>
          <p>
            Apps such as Zapier sign in with OAuth instead (<a href="/.well-known/oauth-authorization-server">authorization server metadata</a>) and send their access
            token the same way. A key or app acts as you, with your role on each page: an editor's key can change content, and only owners and admins read subscribers,
            messages, contacts, sales and webhooks. A page that requires passkeys is reached only by keys made, and apps approved, after signing in with a passkey.
          </p>
          <p>
            Name a page in an address by its id, its handle or <code>@handle</code>. Revoke a key in Settings → API keys and it stops working at once.
          </p>

          <h2 class="h2">Limits</h2>
          <p>
            Each key or app has one count a minute, whichever pages it calls, and the calls that run also count by the day, together with your AI apps' calls. A
            page whose plan gives it its own daily count uses that; other calls count for you, across your pages. A call refused after sign-in (read only, a page
            the key can't reach) counts toward the minute only. The numbers come from your plan; Settings → Usage shows today's count. The editor never counts.
          </p>
          <p>
            Every answer to a key or app that signed in says what's left today in <code>X-RateLimit-Limit</code>, <code>X-RateLimit-Remaining</code> and{" "}
            <code>X-RateLimit-Reset</code>, and this minute in <code>X-RateLimit-Minute-Limit</code>, <code>X-RateLimit-Minute-Remaining</code> and{" "}
            <code>X-RateLimit-Minute-Reset</code> (resets in Unix seconds). Past a limit the answer is <code>429</code> with <code>Retry-After</code>: wait that many
            seconds.
          </p>

          <h2 class="h2">Retries</h2>
          <p>
            Send <code>Idempotency-Key</code> with a write (1 to 255 visible characters, like a UUID). A retry with the same key within 24 hours gets the first answer
            back, marked <code>Idempotent-Replayed: true</code>, instead of running twice. Using the key for a different request is a <code>409</code>. Answers that say
            to try again (a <code>5xx</code> or <code>429</code>) aren't kept, so a retry runs again.
          </p>

          <h2 class="h2">Answers and errors</h2>
          <p>
            Everything is JSON. Lists answer <code>{'{ "data": [...], "next": "…" }'}</code>: pass <code>?cursor=</code> with <code>next</code> for more, until it's{" "}
            <code>null</code>; <code>limit</code> takes 1 to 100 (50 if left out). Errors answer <code>{'{ "error": "<code>", "message": "<a plain sentence>" }'}</code>:
          </p>
          <ul>
            <li>
              <code>401</code>: no token, or it isn't valid any more. Sign in again.
            </li>
            <li>
              <code>403</code>: the key only reads, your role doesn't allow it, the key doesn't include the page, or the page requires a passkey. The message says which.
            </li>
            <li>
              <code>404</code>, <code>409</code>, <code>413</code> (over 256 KB), <code>422</code> (words or links that break the rules, or a limit), <code>429</code> and{" "}
              <code>503</code> (almost ready: try again later).
            </li>
          </ul>

          <h2 class="h2">What it doesn't do</h2>
          <p>
            No call refunds a sale, changes where payouts go, connects Stripe, buys a plan, uploads photos or files, or changes who manages a page. Those stay in the editor,
            or with Stripe.
          </p>

          {[...groups].map(([name, list]) => (
            <>
              <h2 class="h2">{name}</h2>
              {list.map((e) => (
                <EndpointDoc e={e} />
              ))}
            </>
          ))}
        </div>
      </Band>
    </SiteShell>
  );
}

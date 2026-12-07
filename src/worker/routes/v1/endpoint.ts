/**
 * One REST API route, described once: its method and path, what it does in a line, the access it needs, its input
 * schemas and its handler. The same list registers the routes (register, below) and writes the reference and the
 * OpenAPI file (reference.tsx), so the two can't drift.
 *
 * Every endpoint runs the same way (runEndpoint): write access is checked, then the page named in the path (the
 * credential must reach it now, and admin routes need its owner or an admin), then the call is counted against its key's
 * or app's minute and today's allowance, then an Idempotency-Key is honored, then the handler runs and its answer goes out
 * (without sales numbers for editors), and a write on a page is logged in its activity (and, when visitors can see it,
 * sent as the page's page.changed webhook). A refused credential, a page it can't reach and a refused role are never
 * counted against the day; they count toward the minute.
 */
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z, ZodError } from "zod";
import { missingTable, sha256Hex } from "../../auth/crypto";
import { getDb } from "../../db/client";
import type { AppEnv } from "../../env";
import { ServiceError } from "../../errors";
import { later } from "../../later";
import { type Credential, describeCredential, pageForCredential } from "../../services/credentials";
import { type Claim, claimIdempotency, IDEMPOTENCY_KEY } from "../../services/idempotency";
import { open, seal } from "../../services/sealed";
import { type AccessiblePage, canAdmin, isPageContentChange, logActivity } from "../../services/members";
import { emitPageChange } from "../../services/webhooks";
import { callBucket, dayQuotaMessage, dayQuotaNow, minuteBucket, type Quota, takeMinuteQuota, takeQuota } from "../../services/plans";

export type Endpoint = {
  method: "get" | "post" | "patch" | "put" | "delete";
  /** Under /api/v1, like "/pages/:page/blocks". ":page" makes it a page route: a page id, a handle or @handle. */
  path: string;
  /** One line for the reference. */
  summary: string;
  /** "write" refuses read-only keys. */
  access: "read" | "write";
  /** Only the page's owner or an admin (what the editor keeps from editors). */
  admin?: boolean;
  /** Logged in the page's activity after a successful write on it: "added a block", then " via API key "Zap"". */
  activity?: string;
  query?: z.ZodType;
  body?: z.ZodType;
  /** The status of a success (200 unless 201 for something made). */
  status?: 200 | 201;
  /** The handler: `query` and `body` parsed by the schemas above, `raw` the JSON body as sent. */
  run: (c: Context<AppEnv>, input: { query: any; body: any; raw: unknown }) => Promise<unknown>;
};

/** The error body every API answer uses, with the status the code has. */
export function apiError(c: Context<AppEnv>, status: number, error: string, message: string, extra: Record<string, unknown> = {}): Response {
  return c.json({ error, message, ...extra }, status as 400);
}

/**
 * An error as an API answer. After sign-in, "unauthorized" (a read-only key, a role, a page the key doesn't include) is
 * 403 "forbidden": 401 means only that the token itself is missing or bad, which apps like Zapier read as "reconnect".
 */
export function errorAnswer(c: Context<AppEnv>, err: unknown): Response {
  if (err instanceof ServiceError) return err.code === "unauthorized" ? apiError(c, 403, "forbidden", err.message) : apiError(c, err.status, err.code, err.message);
  if (err instanceof ZodError) return apiError(c, 400, "invalid_input", err.issues[0]?.message ?? "Some of that input isn't valid.", { issues: err.issues });
  if (err instanceof SyntaxError) return apiError(c, 400, "invalid_input", "Send the body as JSON.");
  if (err instanceof HTTPException) return err.getResponse();
  console.error("REST API error", err);
  return apiError(c, 500, "internal", "Something went wrong.");
}

const READ_ONLY = "This key can only read. Make a key with read and write access in Settings → API keys.";

/** Product sold counts taken out of an answer, wherever they are in it (editors see no sales, as in the editor). */
export function withoutSoldCounts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSoldCounts);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = withoutSoldCounts(v);
  if (out.type === "product" && "sold" in out) out.sold = null;
  return out;
}

const seconds = (ms: number) => Math.ceil(ms / 1000);

/** Where an identified caller stands: today's count (shared with AI apps) and this minute's (its key's or app's own). */
type Standing = { day: Quota; minute: Quota };

/**
 * Every answer to a key or app that signed in says where it stands: X-RateLimit-Limit, -Remaining and -Reset for the
 * day, and X-RateLimit-Minute-Limit, -Minute-Remaining and -Minute-Reset for the minute (resets in Unix seconds).
 */
function rateHeaders(res: Response, s: Standing) {
  const set = (prefix: string, q: Quota) => {
    res.headers.set(`${prefix}-limit`, String(q.limit));
    res.headers.set(`${prefix}-remaining`, String(q.ok ? Math.max(0, q.limit - q.used) : 0));
    res.headers.set(`${prefix}-reset`, String(seconds(q.resetAt)));
  };
  set("x-ratelimit", s.day);
  set("x-ratelimit-minute", s.minute);
  return res;
}

/**
 * Counts a call. Every call from a key or app that signed in takes one from its minute's count (refused ones too, so a
 * key looping on a page it can't reach is slowed down); a call that runs then takes one from today's, shared with AI
 * apps. Past either, a 429 with Retry-After.
 */
async function meter(c: Context<AppEnv>, cred: Credential, pageId: string | null, runs: boolean): Promise<Standing & { refused: Response | null }> {
  const now = Date.now();
  const dayBucket = await callBucket(c.env, { userId: cred.userId, pageId });
  const minute = await takeMinuteQuota(c.env, minuteBucket(c.env, dayBucket, `${cred.kind}:${cred.id}`), now);
  const refuse = (q: Quota, message: string) => {
    const res = apiError(c, 429, "rate_limited", message);
    res.headers.set("retry-after", String(Math.max(1, seconds(q.resetAt - now))));
    return res;
  };
  if (!minute.ok) {
    const s = Math.max(1, seconds(minute.resetAt - now));
    const n = minute.limit;
    const message = `Slow down: ${cred.kind === "key" ? "this key" : "this app"} can make ${n} ${n === 1 ? "call" : "calls"} a minute. Try again in ${s} second${s === 1 ? "" : "s"}.`;
    return { minute, day: await dayQuotaNow(c.env, dayBucket, now), refused: refuse(minute, message) };
  }
  if (!runs) return { minute, day: await dayQuotaNow(c.env, dayBucket, now), refused: null };
  const day = await takeQuota(c.env, dayBucket, now);
  return { minute, day, refused: day.ok ? null : refuse(day, dayQuotaMessage(c.env, dayBucket)) };
}

/**
 * A call refused after its key or app signed in (read-only, a page it can't reach, a role, a route that doesn't exist):
 * it counts toward the minute, not the day, and the answer says where the caller stands (a 429 past the minute's).
 */
export async function refusedAfterSignIn(c: Context<AppEnv>, pageId: string | null, res: Response): Promise<Response> {
  const m = await meter(c, c.var.credential, pageId, false);
  return rateHeaders(m.refused ?? res, m);
}

/** Parses the input, runs the handler and makes its answer (errors included, so a replay can repeat them). */
async function answer(c: Context<AppEnv>, e: Endpoint): Promise<Response> {
  try {
    const query = e.query ? e.query.parse(c.req.query()) : {};
    let raw: unknown;
    if (e.body) {
      const text = await c.req.text();
      raw = text.trim() ? JSON.parse(text) : {};
    }
    const body = e.body ? e.body.parse(raw) : undefined;
    let result = await e.run(c, { query, body, raw });
    if (c.var.role === "editor") result = withoutSoldCounts(result);
    return c.json(result as object, e.status ?? 200);
  } catch (err) {
    return errorAnswer(c, err);
  }
}

/** Answers kept for replays are sealed like other secrets when the site has INTEGRATIONS_KEY: one may hold a signing secret. */
const SEALED = "sealed:";
async function keep(env: AppEnv["Bindings"], body: string): Promise<string> {
  return env.INTEGRATIONS_KEY ? SEALED + (await seal(env, { body })) : body;
}
async function kept(env: AppEnv["Bindings"], stored: string): Promise<string> {
  if (!stored.startsWith(SEALED)) return stored;
  try {
    return (await open(env, stored.slice(SEALED.length))).body ?? '{"ok":true}';
  } catch {
    // Sealed under a key that has since changed: say it worked, without the answer.
    return '{"ok":true}';
  }
}

/**
 * Honors an Idempotency-Key on a write (services/idempotency.ts): the first request with it runs and its answer is
 * kept, a repeat gets that answer again (with Idempotent-Replayed: true), and a different request with the key, or one
 * while the first runs, is a 409. A key is this key's or app's own, and the request it names includes its page. Answers
 * that say to retry (5xx, 429) aren't kept. Reads ignore the header.
 */
async function idempotent(c: Context<AppEnv>, cred: Credential, pageId: string | null, run: () => Promise<Response>): Promise<Response> {
  const key = c.req.header("idempotency-key");
  if (key === undefined || c.req.method === "GET" || c.req.method === "HEAD") return run();
  if (!IDEMPOTENCY_KEY.test(key)) return apiError(c, 400, "invalid_input", "Idempotency-Key must be 1 to 255 visible characters.");
  const fingerprint = await sha256Hex(`${c.req.method} ${c.req.path}\n${pageId ?? ""}\n${await c.req.text()}`);
  let claim: Claim;
  try {
    claim = await claimIdempotency(getDb(c.env.DB), { userId: cred.userId, scope: `${cred.kind}:${cred.id}`, key, fingerprint });
  } catch (e) {
    if (missingTable(e)) return apiError(c, 503, "not_ready", "Idempotency-Key is almost ready. Try again in a little while, or send the request without it.");
    throw e;
  }
  if ("replay" in claim) {
    return new Response(await kept(c.env, claim.replay.body), { status: claim.replay.status, headers: { "content-type": "application/json", "idempotent-replayed": "true" } });
  }
  if ("conflict" in claim) {
    return apiError(
      c,
      409,
      "conflict",
      claim.conflict === "running" ? "A request with this Idempotency-Key is still running. Try again in a moment." : "That Idempotency-Key was already used for a different request.",
    );
  }
  let res: Response;
  try {
    res = await run();
  } catch (e) {
    await claim.release().catch((err: unknown) => console.error("Giving back an Idempotency-Key failed", err));
    throw e;
  }
  // The write is done either way: a claim that can't be saved or given back only waits out IDEMPOTENCY_RUNNING_MS.
  try {
    if (res.status >= 500 || res.status === 429) await claim.release();
    else await claim.done(res.status, await keep(c.env, await res.clone().text()));
  } catch (err) {
    console.error("Saving an Idempotency-Key's answer failed", err);
  }
  return res;
}

/**
 * After a write on a page: logs it in the page's activity, naming the key or app, and when it changed what visitors see
 * (blocks, profile, design, social icons) sends the page's page.changed webhook, as the editor does. After the answer.
 */
async function remember(c: Context<AppEnv>, e: Endpoint, cred: Credential, page: AccessiblePage) {
  const action = e.activity!;
  const visible = isPageContentChange(e.method.toUpperCase(), e.path.replace(/^\/pages\/:page/, ""));
  await later("Logging an API change", async () => {
    await logActivity(getDb(c.env.DB), page.pageId, cred.userId, `${action} via ${await describeCredential(c.env, cred)}`);
    if (visible) await emitPageChange(c.env, page.pageId, { action, userId: cred.userId, via: "api" });
  });
}

/** One endpoint's call, from its access check to its answer (see the top of this file). */
export async function runEndpoint(c: Context<AppEnv>, e: Endpoint): Promise<Response> {
  const cred = c.var.credential;
  let page: AccessiblePage | null = null;
  try {
    if (e.access === "write" && cred.access !== "write") throw new ServiceError("unauthorized", READ_ONLY);
    if (e.path.includes(":page")) {
      page = await pageForCredential(c.env, cred, c.req.param("page") ?? "");
      c.set("pageId", page.pageId);
      c.set("role", page.role);
      if (e.admin && !canAdmin(page.role)) throw new ServiceError("unauthorized", `Only the page's owner or an admin can do that. You're an editor on @${page.handle}.`);
    }
  } catch (err) {
    return refusedAfterSignIn(c, page?.pageId ?? null, errorAnswer(c, err));
  }
  const standing = await meter(c, cred, page?.pageId ?? null, true);
  if (standing.refused) return rateHeaders(standing.refused, standing);
  let res: Response;
  try {
    res = await idempotent(c, cred, page?.pageId ?? null, () => answer(c, e));
  } catch (err) {
    res = errorAnswer(c, err);
  }
  if (page && e.activity && res.status < 400 && !res.headers.has("idempotent-replayed")) await remember(c, e, cred, page);
  return rateHeaders(res, standing);
}

/** Registers each endpoint on the API's app, under /api/v1. */
export function register(app: Hono<AppEnv>, endpoints: Endpoint[]): void {
  for (const e of endpoints) app.on(e.method.toUpperCase(), `/api/v1${e.path}`, (c) => runEndpoint(c, e));
}

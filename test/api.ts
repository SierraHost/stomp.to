import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { expect } from "vitest";
import { createApp } from "../src/worker/app";
import type { Env } from "../src/worker/env";
import type { PageView } from "../src/worker/services/pages";
import { call, ORIGIN, signIn, uniqueHandle } from "./helpers";

/**
 * The REST API as a script calls it: a bearer token, JSON, no cookie and no Origin header. Keys are made through
 * Settings' own route, at runtime.
 */

/** Makes an API key for the person signed in with `cookie` and returns it (every page they manage unless `pages`). */
export async function makeKey(cookie: string, opts: { access?: "read" | "write"; pages?: string[] | "all"; name?: string } = {}): Promise<string> {
  const res = await call("/api/account/keys", { method: "POST", cookie, json: { name: opts.name ?? "Zap", access: opts.access ?? "write", pages: opts.pages ?? "all" } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { secret: string }).secret;
}

const request = (path: string, token: string | null, init: RequestInit & { json?: unknown } = {}) => {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  return new Request(`${ORIGIN}/api/v1${path}`, { ...init, headers, body, redirect: "manual" });
};

/** A call to /api/v1 through the whole Worker (the OAuth provider included). `token` null sends no Authorization. */
export async function v1(path: string, token: string | null, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const { exports } = await import("cloudflare:workers");
  return exports.default.fetch(request(path, token, init));
}

/** The same call to the app alone, with env changed by `patch` (PLAN_LIMITS, say); waits for its after-answer work. */
export async function v1With(patch: Partial<Env>, path: string, token: string | null, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await createApp().fetch(request(path, token, init), { ...env, ...patch } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export const userIdOf = async (cookie: string) => ((await (await call("/api/me", { cookie })).json()) as { user: { id: string } }).user.id;

/** Someone signed in with a page of their own. */
export async function owner(prefix = "api") {
  const cookie = await signIn();
  const handle = uniqueHandle(prefix);
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as PageView;
  return { cookie, handle, page, userId: await userIdOf(cookie) };
}

/** A JSON answer's body. */
export const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;

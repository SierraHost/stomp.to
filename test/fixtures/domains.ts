/**
 * Custom domains in tests: the env that turns them on (DOMAIN_VARS, test/fixtures/cloudflare.ts), and requests through
 * the whole Worker with it, to the main host or to a page's own domain. Cloudflare and DNS are the fakes in
 * test/fixtures/cloudflare.ts and test/fixtures/dns.ts.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import type { Env } from "../../src/worker/env";
import worker from "../../src/worker/index";
import { DOMAIN_VARS } from "./cloudflare";

/** The test env with custom domains on (and anything in `extra`). */
export const domainEnv = (extra: Partial<Env> = {}) => ({ ...env, ...DOMAIN_VARS, ...extra }) as Env;

/**
 * A request through the whole Worker with custom domains on: `url` is a path on the main host (https://stomp.test) or a
 * full URL (a page's own domain). Non-GET requests send the main host's Origin unless `headers` say otherwise. Waits for
 * the work done after the answer.
 */
export async function domainCall(url: string, init: RequestInit & { cookie?: string; json?: unknown; env?: Partial<Env> } = {}): Promise<Response> {
  const full = url.startsWith("http") ? url : `${DOMAIN_VARS.SITE_URL}${url}`;
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.method && !["GET", "HEAD"].includes(init.method) && !headers.has("origin")) headers.set("origin", DOMAIN_VARS.SITE_URL);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(full, { ...init, headers, body, redirect: "manual" }) as Request<unknown, IncomingRequestCfProperties>, domainEnv(init.env), ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

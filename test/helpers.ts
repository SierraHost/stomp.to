import { env } from "cloudflare:test";
import { getDb, newId } from "../src/worker/db/client";
import { users } from "../src/worker/db/schema";

export const db = () => getDb(env.DB);

export async function makeUser(email = `${newId()}@example.com`): Promise<string> {
  const id = newId();
  await db().insert(users).values({ id, email, createdAt: Date.now() });
  return id;
}

/** Digits only, so a random handle can never spell a blocked word by chance. */
export function uniqueHandle(prefix = "user"): string {
  return `${prefix}${crypto.getRandomValues(new Uint32Array(2)).join("").slice(0, 10)}`;
}

import { exports } from "cloudflare:workers";

export const ORIGIN = "https://stomp.test";

export function call(path: string, init: RequestInit & { cookie?: string; json?: unknown } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  // Browsers send Origin on every non-GET request; tests do the same unless they override it.
  if (init.method && !["GET", "HEAD"].includes(init.method) && !headers.has("origin")) headers.set("origin", ORIGIN);
  if (headers.get("origin") === "") headers.delete("origin"); // origin: "" simulates a non-browser client
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, body, redirect: "manual" }));
}

/** Signs in through the real magic-link flow (DEV_MODE) and returns the session cookie. */
export async function signIn(email = `${newId()}@example.com`): Promise<string> {
  const res = await call("/api/auth/request", { method: "POST", json: { email } });
  const { devLink } = (await res.json()) as { devLink: string };
  const token = new URL(devLink).searchParams.get("token")!;
  const verify = await call("/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
    body: new URLSearchParams({ token }).toString(),
  });
  const setCookie = verify.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0]!;
}

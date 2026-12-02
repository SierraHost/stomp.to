import type { Env } from "./env";

/**
 * Per-client rate limiting through Cloudflare's Rate Limiting binding. Requests without
 * CF-Connecting-IP (local tools, tests) are not limited; in production Cloudflare always sets it.
 */
export async function allow(limiter: RateLimit | undefined, request: Request, scope = ""): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip");
  if (!limiter || !ip) return true;
  const { success } = await limiter.limit({ key: `${ip}:${scope}` });
  return success;
}

export type Limiters = Pick<Env, "AUTH_LIMITER" | "HIT_LIMITER">;

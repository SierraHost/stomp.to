import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";

const metadata = async (url: string, envOverride: Partial<typeof env> = {}) => {
  const res = await worker.fetch(
    new Request(url, { headers: { "x-forwarded-proto": "https" } }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...envOverride },
    createExecutionContext(),
  );
  return (await res.json()) as { issuer: string; authorization_endpoint: string };
};

describe("dev tunnel support", () => {
  it("in DEV_MODE, treats a request forwarded over https as https", async () => {
    const body = await metadata("http://phone-test.trycloudflare.com/.well-known/oauth-authorization-server");
    expect(body.issuer).toBe("https://phone-test.trycloudflare.com");
    expect(body.authorization_endpoint).toBe("https://phone-test.trycloudflare.com/oauth/authorize");
  });

  it("ignores X-Forwarded-Proto outside DEV_MODE", async () => {
    const body = await metadata("http://localhost/.well-known/oauth-authorization-server", { DEV_MODE: undefined });
    expect(body.issuer).toBe("http://localhost");
  });
});

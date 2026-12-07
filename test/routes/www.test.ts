import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import worker from "../../src/worker/index";

const get = (url: string, extra: Partial<Env> = {}) =>
  worker.fetch(new Request(url, { redirect: "manual" }) as Request<unknown, IncomingRequestCfProperties>, { ...env, ...extra } as Env, createExecutionContext());

describe("www host", () => {
  it("permanently redirects www to the bare domain, keeping path and query", async () => {
    const res = await exports.default.fetch(new Request("https://www.stomp.test/alice?ref=bio", { redirect: "manual" }));
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://stomp.test/alice?ref=bio");
  });

  it("with SITE_URL set, sends only the site's own www. host there", async () => {
    const res = await get("https://www.stomp.test/maya?x=1", { SITE_URL: "https://stomp.test" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://stomp.test/maya?x=1");
    // Another www. host is left alone: a page's own www. domain would loop with its DNS company's forward.
    expect((await get("https://www.example.org/", { SITE_URL: "https://stomp.test" })).status).not.toBe(301);
  });

  it("without SITE_URL, sends any www. host to the host without it, as before", async () => {
    const res = await get("https://www.example.org/maya", { SITE_URL: "" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://example.org/maya");
  });
});

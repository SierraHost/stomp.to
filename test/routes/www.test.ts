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

const send = (url: string, init: RequestInit = {}) =>
  worker.fetch(new Request(url, { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>, env as Env, createExecutionContext());

describe("plain http", () => {
  it("permanently redirects http to https, keeping path and query", async () => {
    const res = await send("http://stomp.test/alice?ref=bio");
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://stomp.test/alice?ref=bio");
  });

  it("sends http://www. to https without www. in one step", async () => {
    const res = await send("http://www.stomp.test/");
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://stomp.test/");
  });

  it("keeps the method for anything but GET and HEAD, so an AI app's POST isn't turned into a GET", async () => {
    const res = await send("http://stomp.test/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://stomp.test/mcp");
  });

  it("leaves http on localhost alone, for local development", async () => {
    for (const url of ["http://localhost/robots.txt", "http://127.0.0.1/robots.txt", "http://[::1]/robots.txt"]) {
      const res = await send(url);
      expect(res.status, url).toBe(200);
    }
  });
});

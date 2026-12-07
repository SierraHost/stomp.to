import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/worker/app";
import { siteLlmsTxt } from "../../src/worker/render/discovery";
import { ENDPOINTS } from "../../src/worker/routes/v1";
import { openApiPath } from "../../src/worker/routes/v1/reference";
import { call, ORIGIN } from "../helpers";

/** Text as the page's HTML holds it. */
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

type OpenApi = { openapi: string; servers: { url: string }[]; paths: Record<string, Record<string, { summary: string; requestBody?: { content: Record<string, { schema: unknown }> } }>> };

describe("the REST API's reference", () => {
  it("is an OpenAPI file with one operation for each endpoint, and nothing that moves money or people", async () => {
    const res = await call("/api/v1/openapi.json");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as OpenApi;
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers).toEqual([{ url: `${ORIGIN}/api/v1` }]);
    const operations = Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m} ${path}`));
    expect(operations.sort()).toEqual(ENDPOINTS.map((e) => `${e.method} ${openApiPath(e.path)}`).sort());
    for (const path of Object.keys(doc.paths)) expect(path).not.toMatch(/refund|payout|connect|disconnect|\/pro\b|handover|people/);
    const addBlock = doc.paths["/pages/{page}/blocks"]!.post!.requestBody!.content["application/json"]!.schema;
    expect(JSON.stringify(addBlock)).toContain('"const":"link"');
    expect(JSON.stringify(addBlock)).toContain('"position"');
  });

  it("is a page for people that lists every endpoint", async () => {
    const res = await call("/api/docs");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    for (const e of ENDPOINTS) {
      expect(html).toContain(`${e.method.toUpperCase()} ${openApiPath(e.path)}`);
      expect(html).toContain(escape(e.summary));
    }
    expect(html).toContain("Bearer $STOMP_API_KEY");
    expect(html).not.toMatch(/stomp_sk_[A-Za-z0-9_-]{43}/);
  });

  it("names this site's own address, never another's", async () => {
    const res = await createApp().request("https://links.example.com/api/docs", {}, env);
    const html = await res.text();
    expect(html).toContain("https://links.example.com/api/v1");
    expect(html).not.toContain("stomp.to/");
    const doc = (await (await createApp().request("https://links.example.com/api/v1/openapi.json", {}, env)).json()) as OpenApi;
    expect(doc.servers[0]!.url).toBe("https://links.example.com/api/v1");
  });

  it("is in llms.txt", () => {
    const llms = siteLlmsTxt("https://links.example.com", null);
    expect(llms).toContain("https://links.example.com/api/v1 ");
    expect(llms).toContain("https://links.example.com/api/docs");
    expect(llms).toContain("https://links.example.com/api/v1/openapi.json");
  });
});

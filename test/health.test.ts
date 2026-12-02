import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("GET /api/health responds ok", async () => {
  const res = await exports.default.fetch("https://stomp.test/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});
